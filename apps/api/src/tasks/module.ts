import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { TaskQueue } from './constants';

import { ChannelAddressGeneratorTask } from './address';
import { Channel } from '../models';

@Module({
  imports: [
    TypeOrmModule.forFeature([Channel]),
    BullModule.registerQueue({ name: TaskQueue.ChannelAddress }),
  ],
  providers: [ChannelAddressGeneratorTask],
})
export class TasksModule {}
