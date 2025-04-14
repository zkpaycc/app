import { Queue } from 'bullmq';
import { TaskQueue } from '../constants';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';

@Injectable()
export class ChainQueue {
  constructor(
    @InjectQueue(TaskQueue.Chain97BlockProcessor)
    private readonly chain97: Queue,
    @InjectQueue(TaskQueue.Chain84532BlockProcessor)
    private readonly chain84532: Queue,
    @InjectQueue(TaskQueue.Chain11155111BlockProcessor)
    private readonly chain11155111: Queue
  ) {}

  getQueue(chainId: number): Queue {
    switch (chainId) {
      case 97:
        return this.chain97;
      case 84532:
        return this.chain84532;
      case 11155111:
        return this.chain11155111;
      default:
        // NOTE: all the supported chains in config file required to list here.
        throw new Error(`chain ${chainId} has no processing queue setup`);
    }
  }
}
