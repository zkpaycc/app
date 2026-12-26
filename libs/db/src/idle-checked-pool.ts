import pg, { type PoolClient, type PoolConfig } from 'pg';
import { DatabaseUnreachableError } from './database-outage.js';

const IDLE_TIMEOUT_MS = 10_000;
const PROBE_AFTER_IDLE_MS = 1_000;
const PROBE_TIMEOUT_MS = 1_000;

type CheckoutCallback = (
  err: Error | undefined,
  client: PoolClient | undefined,
  done: PoolClient['release'],
) => void;

/**
 * A `pg` pool that never hands out a connection that still owes an answer, or that the server or
 * the network dropped while idle.
 *
 * `pg` retires idle connections with a timer and a socket listener. Neither runs while Cloud Run
 * withholds CPU between requests, so the first query afterwards would fail on a closed socket, or
 * hang on one the network forgot. Age and liveness are therefore checked again at checkout.
 */
export class IdleCheckedPool extends pg.Pool {
  private readonly releasedAt = new WeakMap<PoolClient, number>();

  constructor(config?: PoolConfig) {
    super({ ...config, idleTimeoutMillis: IDLE_TIMEOUT_MS });
    this.on('release', (_err, client) => {
      this.releasedAt.set(client, Date.now());
    });
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: CheckoutCallback): void;
  override connect(callback?: CheckoutCallback): Promise<PoolClient> | undefined {
    const checkout = this.checkOutLiveClient();
    if (callback === undefined) return checkout;
    checkout.then(
      (client) => {
        callback(undefined, client, (discard) => {
          client.release(discard);
        });
      },
      (err: unknown) => {
        callback(err instanceof Error ? err : new Error(String(err)), undefined, () => {});
      },
    );
    return undefined;
  }

  private async checkOutLiveClient(): Promise<PoolClient> {
    for (;;) {
      const client = await super.connect().catch((error: unknown) => {
        throw new DatabaseUnreachableError(error);
      });
      if (await this.isUsable(client)) return client;
      client.release(true);
    }
  }

  private async isUsable(client: PoolClient): Promise<boolean> {
    const releasedAt = this.releasedAt.get(client);
    if (releasedAt === undefined) return true;
    if (owesAnAnswer(client)) return false;
    const idleMs = Date.now() - releasedAt;
    if (idleMs < PROBE_AFTER_IDLE_MS) return true;
    return idleMs < IDLE_TIMEOUT_MS && (await answersProbe(client));
  }
}

/** `pg` gives up waiting for a query, but the next one on the same connection would wait for it. */
function owesAnAnswer(client: PoolClient): boolean {
  return Boolean((client as PoolClient & { readonly _activeQuery: unknown })._activeQuery);
}

async function answersProbe(client: PoolClient): Promise<boolean> {
  const ignoreError = (): void => {};
  client.on('error', ignoreError);
  try {
    return await answersWithin(client.query('SELECT 1'), PROBE_TIMEOUT_MS);
  } finally {
    client.off('error', ignoreError);
  }
}

/**
 * The deadline yields once to pending I/O, because after a stalled event loop the timer fires
 * before a reply that already reached the socket is read.
 */
async function answersWithin(reply: Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reply.then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          setImmediate(resolve, false);
        }, limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
