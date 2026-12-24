import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

const MAX_ATTEMPTS = 7;
/** Doubles with every attempt, so a block is given up after about four minutes. */
const FIRST_RETRY_DELAY_MS = 4_000;

interface BlockJob {
  readonly height: string;
}

export interface BlockQueueOptions {
  readonly network: string;
  readonly redis: Redis;
  readonly retryDelayMs?: number | undefined;
  readonly onError: (error: Error) => void;
}

export interface BlockWorkerOptions {
  readonly concurrency: number;
  readonly process: (height: bigint) => Promise<void>;
  /** A block failed every attempt and will not be tried again. */
  readonly onGivenUp: (height: bigint, error: Error) => void;
}

export interface BlockWorker {
  /** Waits for the blocks that are being read. */
  close(): Promise<void>;
}

/** The blocks of one network that wait to be read, and the last height that was put there. */
export class BlockQueue {
  private readonly name: string;
  private readonly cursorKey: string;
  private readonly queue: Queue<BlockJob>;
  /** Used when Valkey came back empty. */
  private lastSaved: bigint | undefined;

  constructor(private readonly options: BlockQueueOptions) {
    const { network, redis } = options;
    this.name = `zkpay-blocks-${network.replaceAll(':', '-')}`;
    this.cursorKey = `zkpay:monitor:cursor:${network}`;
    this.queue = new Queue<BlockJob>(this.name, { connection: redis, skipVersionCheck: true });
    this.queue.on('error', options.onError);
  }

  async readCursor(): Promise<bigint | undefined> {
    const height = await this.options.redis.get(this.cursorKey);
    return height === null ? this.lastSaved : BigInt(height);
  }

  async saveCursor(height: bigint): Promise<void> {
    await this.options.redis.set(this.cursorKey, height.toString(10));
    this.lastSaved = height;
  }

  /** Leaves out blocks that are waiting or being read already. */
  async add(heights: readonly bigint[]): Promise<void> {
    await this.addJobs(heights.map((height) => ({ height, jobId: `block-${height.toString(10)}` })));
  }

  /** Has a block read again even if the one it replaced is still being read. */
  async addReplaced(height: bigint, hash: string): Promise<void> {
    await this.addJobs([{ height, jobId: `block-${height.toString(10)}-${hash}` }]);
  }

  /** Forgets every block that is not being read right now. */
  async clear(): Promise<void> {
    await this.queue.drain(true);
  }

  /** How many blocks are not done, those that wait for another attempt included. */
  countUnread(): Promise<number> {
    return this.queue.getJobCountByTypes('wait', 'active', 'delayed');
  }

  /** How many blocks can be read now or are being read. */
  countReady(): Promise<number> {
    return this.queue.getJobCountByTypes('wait', 'active');
  }

  startWorker({ concurrency, process, onGivenUp }: BlockWorkerOptions): BlockWorker {
    const connection = this.options.redis.duplicate({ maxRetriesPerRequest: null });
    const worker = new Worker<BlockJob>(this.name, (job) => process(heightOf(job)), {
      connection,
      concurrency,
      maxStalledCount: MAX_ATTEMPTS,
    });
    worker.on('failed', (job, error) => {
      if (job !== undefined && job.attemptsMade >= MAX_ATTEMPTS) onGivenUp(heightOf(job), error);
    });
    worker.on('error', this.options.onError);
    return {
      close: async () => {
        await worker.close();
        connection.disconnect();
      },
    };
  }

  async close(): Promise<void> {
    await this.queue.close();
  }

  private async addJobs(
    blocks: readonly { readonly height: bigint; readonly jobId: string }[],
  ): Promise<void> {
    if (blocks.length === 0) return;
    const delay = this.options.retryDelayMs ?? FIRST_RETRY_DELAY_MS;
    await this.queue.addBulk(
      blocks.map(({ height, jobId }) => ({
        name: 'block',
        data: { height: height.toString(10) },
        opts: {
          jobId,
          attempts: MAX_ATTEMPTS,
          backoff: { type: 'exponential', delay },
          removeOnComplete: true,
          removeOnFail: true,
        },
      })),
    );
  }
}

function heightOf(job: Job<BlockJob>): bigint {
  return BigInt(job.data.height);
}
