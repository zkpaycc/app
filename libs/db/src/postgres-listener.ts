import type { StructuredLogger } from '@app/domain';
import { Client as PgClient } from 'pg';

const DEFAULT_RETRY_DELAY_MS = 1_000;
const RESPONSE_TIMEOUT_MS = 10_000;
/** Without it a connection the network silently dropped is noticed only after about two hours. */
const KEEP_ALIVE_IDLE_MS = 10_000;

export interface PostgresListenerOptions {
  readonly connectionString: string;
  readonly channel: string;
  readonly logger: StructuredLogger;
  readonly onNotification: (payload: string) => void;
  /** Runs after every connect. Postgres does not repeat what was sent before it. */
  readonly onListening: () => void;
  readonly retryDelayMs?: number;
}

/** Listens on a Postgres channel, and connects again whenever the connection is lost. */
export class PostgresListener {
  private client: PgClient | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private isStopped = false;

  constructor(private readonly options: PostgresListenerOptions) {}

  /** Resolves after the first attempt, whether or not it succeeded. */
  async start(): Promise<void> {
    const { connectionString, channel, onNotification, onListening } = this.options;
    const client = new PgClient({
      connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEP_ALIVE_IDLE_MS,
      connectionTimeoutMillis: RESPONSE_TIMEOUT_MS,
      query_timeout: RESPONSE_TIMEOUT_MS,
    });
    this.client = client;
    let lastError: unknown;
    client.on('error', (error) => {
      lastError = error;
    });
    client.on('notification', ({ payload }) => {
      onNotification(payload ?? '');
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${client.escapeIdentifier(channel)}`);
    } catch (error) {
      void client.end().catch(() => undefined);
      this.retry(error);
      return;
    }
    client.once('end', () => {
      this.retry(lastError);
    });
    onListening();
  }

  /** Does not wait for the server, which may be the reason for stopping. */
  stop(): void {
    this.isStopped = true;
    clearTimeout(this.retryTimer);
    void this.client?.end().catch(() => undefined);
  }

  private retry(error: unknown): void {
    if (this.isStopped) return;
    const { channel, logger, retryDelayMs = DEFAULT_RETRY_DELAY_MS } = this.options;
    logger.warn('postgres_listener_disconnected', { channel, error });
    this.retryTimer = setTimeout(() => void this.start(), retryDelayMs);
    this.retryTimer.unref();
  }
}
