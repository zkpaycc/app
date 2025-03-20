import { JobsOptions } from 'bullmq';

export enum TaskQueue {
  ChannelAddress = 'channel-address',
}

export const defaultJobOptions: JobsOptions = {
  removeOnComplete: {
    age: 3600, // keep up to 1 hour
    count: 1000, // keep up to 1000 jobs
  },
  removeOnFail: {
    count: 1000, // keep up to 1000 jobs
    age: 24 * 3600, // keep up to 24 hours
  },
};

export const generateAddressJobOptions: JobsOptions = {
  ...{
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
  },
  ...defaultJobOptions,
};
