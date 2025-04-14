import { JobsOptions } from 'bullmq';

export enum TaskQueue {
  ChannelAddress = 'channel-address',
  LatestBlockProcessor = 'latest-block-processor',
  Chain97BlockProcessor = 'chain-97-block-processor',
  Chain84532BlockProcessor = 'chain-84532-block-processor',
  Chain11155111BlockProcessor = 'chain-11155111-block-processor',
  VerifyTransaction = 'verify-transaction',
  WebhookTransaction = 'webhook-transaction',
  AutoSettlement = 'auto-settlement',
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

export const processBlockJobOptions: JobsOptions = {
  ...{
    attempts: 10,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
  },
  ...defaultJobOptions,
};

export const webhookJobOptions: JobsOptions = {
  ...{
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 10_000,
    },
  },
  ...defaultJobOptions,
};

export const verifyTxnJobOptions: JobsOptions = {
  ...{
    attempts: 20,
    backoff: {
      type: 'exponential',
      delay: 5_000,
    },
  },
  ...defaultJobOptions,
};

export const settlementJobOptions: JobsOptions = {
  ...{
    attempts: 1, // automatic settlement should only perform once, give up on fail to prevent burning gas.
  },
  ...defaultJobOptions,
};
