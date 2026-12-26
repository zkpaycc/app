import { Redis, type RedisOptions } from 'ioredis';

const ANSWER_TIMEOUT_MS = 1_000;
/** BullMQ waits up to 10 s for a job with one command. */
const WAITING_COMMAND_TIMEOUT_MS = 15_000;

type Duplicate = Redis['duplicate'];

export type RedisClientOptions = Omit<RedisOptions, 'replyMapping'>;

export class TimeLimitedRedis extends Redis {
  constructor(options: RedisClientOptions) {
    super({
      ...options,
      maxRetriesPerRequest: 1,
      commandTimeout: ANSWER_TIMEOUT_MS,
      socketTimeout: ANSWER_TIMEOUT_MS,
    });
  }

  /** Copies are made for commands that wait on purpose, so they get more time. */
  override duplicate(override?: Parameters<Duplicate>[0]): ReturnType<Duplicate> {
    return super.duplicate({
      commandTimeout: undefined,
      socketTimeout: WAITING_COMMAND_TIMEOUT_MS,
      ...override,
    });
  }
}
