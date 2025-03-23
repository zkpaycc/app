import { ConnectionOptions, QueueOptions } from 'bullmq';
import { Redis } from 'ioredis';

const connection = (): ConnectionOptions => {
  if (process.env.NODE_ENV == 'test') {
    return {};
  }

  return new Redis(process.env.REDIS_URL!, {
    maxRetriesPerRequest: null,
  });
};

export const bullConfig: QueueOptions = {
  connection: connection(),
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: true,
  },
};
