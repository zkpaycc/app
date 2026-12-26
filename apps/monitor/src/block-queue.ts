import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

const CONCURRENT_READS = 6;
const MAX_ATTEMPTS = 7;
/** Doubles with every attempt, so a block is given up after about four minutes. */
const FIRST_RETRY_DELAY_MS = 4_000;

export interface QueuedBlock {
  readonly number: bigint;
  /** Has a block queued even if another one at that height is waiting or being read. */
  readonly hash?: string | undefined;
  readonly readAt?: Date | undefined;
}

interface BlockJob {
  readonly height: string;
  readonly hash?: string | undefined;
  readonly readAt?: string | undefined;
}

export interface BlockQueueOptions<Block> {
  readonly name: string;
  readonly redis: Redis;
  readonly retryDelayMs?: number | undefined;
  readonly read: (block: Block) => Promise<void>;
  /** Every attempt to read a block failed or ended the process, and it will not be tried again. */
  readonly onGivenUp: (block: Block, error: Error) => void;
  readonly onError: (error: Error) => void;
}

export class BlockQueue<Block extends QueuedBlock = QueuedBlock> {
  private readonly queue: Queue<BlockJob>;
  private worker: Worker<BlockJob> | undefined;

  constructor(private readonly options: BlockQueueOptions<Block>) {
    const { name, redis, onError } = options;
    this.queue = new Queue<BlockJob>(name, { connection: redis, skipVersionCheck: true });
    this.queue.on('error', onError);
  }

  startReading(): void {
    this.worker ??= this.createWorker();
  }

  async stopReading(): Promise<void> {
    await this.worker?.close();
  }

  async close(): Promise<void> {
    await this.queue.close();
  }

  async add(blocks: readonly Block[]): Promise<void> {
    if (blocks.length === 0) return;
    const delay = this.options.retryDelayMs ?? FIRST_RETRY_DELAY_MS;
    await this.queue.addBulk(
      blocks.map((block) => ({
        name: 'block',
        data: {
          height: block.number.toString(10),
          hash: block.hash,
          readAt: block.readAt?.toISOString(),
        },
        opts: {
          jobId: jobIdOf(block),
          attempts: MAX_ATTEMPTS,
          backoff: { type: 'exponential', delay },
          removeOnComplete: true,
          removeOnFail: true,
        },
      })),
    );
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

  private createWorker(): Worker<BlockJob> {
    const { name, redis, read, onGivenUp, onError } = this.options;
    const connection = redis.duplicate({ maxRetriesPerRequest: null });
    const blockOf = ({ data: { height, hash, readAt } }: Job<BlockJob>): Block =>
      ({ number: BigInt(height), hash, readAt: readAt && new Date(readAt) }) as Block;
    const worker = new Worker<BlockJob>(name, (job) => read(blockOf(job)), {
      connection,
      concurrency: CONCURRENT_READS,
      maxStalledCount: MAX_ATTEMPTS,
    });
    worker.on('failed', (job, error) => {
      if (job?.finishedOn !== undefined) onGivenUp(blockOf(job), error);
    });
    worker.on('closed', () => {
      connection.disconnect();
    });
    worker.on('error', onError);
    return worker;
  }
}

function jobIdOf({ number, hash }: QueuedBlock): string {
  const id = `block-${number.toString(10)}`;
  return hash === undefined ? id : `${id}-${hash}`;
}
