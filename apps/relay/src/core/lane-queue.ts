import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { SignatureError } from './courier.js';
import type { DueReceiver } from './delivery-store.js';
import { LANES, paceOf, type Lane, type SigningBudget } from './lanes.js';

/**
 * Covers worst-case single turn (4s on-chain verify + 3s KMS sign + 5s HTTP timeout = 12s) so slow
 * receivers cannot exhaust worker concurrency slots or trigger false stall lock renewals.
 */
const LONGEST_TURN_MS = 12_000;
const PAUSE_WITHOUT_SIGNATURES_MS = 5_000;
const LOCK_MS = 15_000;

interface Turn {
  readonly receiver: string;
  readonly place: number;
}

export interface LaneQueueOptions {
  readonly lane: Lane;
  readonly budget: SigningBudget;
  readonly aheadMs: number;
  readonly redis: Redis;
  readonly deliverNext: (receiver: string) => Promise<void>;
  readonly onTurnEnd: () => void;
  readonly onError: (error: Error) => void;
}

/**
 * Whose turn it is in one lane, for all relays together. What is sent in a turn is up to Postgres,
 * so a turn too many or a lost one does no harm.
 */
export class LaneQueue {
  /** With this many to choose from, those that have all their turns cannot keep others out. */
  readonly mostReceivers: number;
  private readonly turnsAhead: number;
  private readonly queue: Queue<Turn>;
  private readonly worker: Worker<Turn>;
  private readonly workerRedis: Redis;
  private readonly underWay = new Set<Promise<void>>();

  constructor(private readonly options: LaneQueueOptions) {
    const { lane, budget, aheadMs, redis, onTurnEnd, onError } = options;
    const name = `zkpay-webhooks-${lane}`;
    const pace = paceOf(lane, budget);
    const turnsWithin = (ms: number): number => Math.ceil((pace.max * ms) / pace.duration);
    const places = turnsWithin(LONGEST_TURN_MS);
    this.turnsAhead = turnsWithin(aheadMs);
    this.mostReceivers = places + this.turnsAhead;
    this.workerRedis = redis.duplicate({ maxRetriesPerRequest: null });
    this.queue = new Queue<Turn>(name, { connection: redis, skipVersionCheck: true });
    this.worker = new Worker<Turn>(name, ({ data }) => this.follow(this.takeTurn(data)), {
      connection: this.workerRedis,
      limiter: pace,
      concurrency: places,
      lockDuration: LOCK_MS,
      stalledInterval: LOCK_MS,
      skipVersionCheck: true,
    });
    this.queue.on('error', onError);
    this.worker.on('error', onError);
    this.worker.on('completed', onTurnEnd);
    this.worker.on('failed', (_job, error) => {
      onError(error);
      onTurnEnd();
    });
  }

  async fill(receivers: readonly Pick<DueReceiver, 'receiver' | 'due'>[]): Promise<void> {
    const { atOncePerReceiver } = LANES[this.options.lane];
    const turns = receivers.flatMap(({ receiver, due }) =>
      Array.from({ length: Math.min(due, atOncePerReceiver) }, (_, place) => ({ receiver, place })),
    );
    while (turns.length > 0 && (await this.queue.getWaitingCount()) < this.turnsAhead) {
      await this.addTurns(turns.splice(0, this.turnsAhead));
    }
  }

  async stopTurns(): Promise<void> {
    const isValkeyGone = this.workerRedis.status !== 'ready';
    await this.worker.close(isValkeyGone);
    this.workerRedis.disconnect();
    await Promise.allSettled(this.underWay);
  }

  async close(): Promise<void> {
    await this.queue.close();
  }

  private async follow(turn: Promise<void>): Promise<void> {
    this.underWay.add(turn);
    try {
      await turn;
    } finally {
      this.underWay.delete(turn);
    }
  }

  private async takeTurn({ receiver }: Turn): Promise<void> {
    try {
      await this.options.deliverNext(receiver);
    } catch (error) {
      if (error instanceof SignatureError) await this.queue.rateLimit(PAUSE_WITHOUT_SIGNATURES_MS);
      throw error;
    }
  }

  private async addTurns(turns: readonly Turn[]): Promise<void> {
    await this.queue.addBulk(
      turns.map((turn) => ({
        name: 'turn',
        data: turn,
        opts: {
          deduplication: { id: `${turn.receiver}#${String(turn.place)}` },
          removeOnComplete: true,
          removeOnFail: true,
        },
      })),
    );
  }
}
