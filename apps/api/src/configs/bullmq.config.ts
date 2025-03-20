import { QueueOptions } from 'bullmq';
import { Redis } from 'ioredis';

export const bullConfig: QueueOptions = {
  connection: new Redis(process.env.REDIS_URL || '', {
    maxRetriesPerRequest: null,
  }),
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: true,
  },
};
