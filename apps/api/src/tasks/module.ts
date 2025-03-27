import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { TaskQueue } from './constants';

import { ChannelAddressGeneratorTask } from './address';
import { Channel } from '../models';
import { CronInitiatorModule } from './cron-initiator.module';
import { BlockProcessorTaskModule } from './block-processor';
import { LatestBlockProcessorTaskModule } from './latest-block-processor/module';
import { WebhookTransactionModule } from './webhook-transaction';
import { SettlementModule } from './settlement';

@Module({
  imports: [
    TypeOrmModule.forFeature([Channel]),
    BullModule.registerQueue({ name: TaskQueue.ChannelAddress }),
    CronInitiatorModule,
    LatestBlockProcessorTaskModule,
    BlockProcessorTaskModule,
    WebhookTransactionModule,
    SettlementModule,
  ],
  providers: [ChannelAddressGeneratorTask],
})
export class TasksModule {}
