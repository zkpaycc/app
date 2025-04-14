import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Block } from '../../models';
import { LatestBlockProcessor } from './task';
import { ChainQueue } from './chain.queue';
import { BullModule } from '@nestjs/bullmq';
import { TaskQueue } from '../constants';
import { EVMProviderFactory } from '../../services/transaction-parser';

@Module({
  imports: [
    TypeOrmModule.forFeature([Block]),
    BullModule.registerQueue(
      { name: TaskQueue.LatestBlockProcessor },
      { name: TaskQueue.Chain97BlockProcessor },
      { name: TaskQueue.Chain84532BlockProcessor },
      { name: TaskQueue.Chain11155111BlockProcessor }
    ),
  ],
  providers: [ChainQueue, EVMProviderFactory, LatestBlockProcessor],
})
export class LatestBlockProcessorTaskModule {}
