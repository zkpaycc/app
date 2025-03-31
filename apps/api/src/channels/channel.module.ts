import { Module } from '@nestjs/common';
import { ChannelController } from './channel.controller';
import { ChannelService } from './channel.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../models/channel.model';
import { HttpModule } from '@nestjs/axios';
import { BlockscoutAdapterService } from '../adaptors';
import { BullModule } from '@nestjs/bullmq';
import { TaskQueue } from '../tasks/constants';
import { GetChannelService } from './get-channel.service';
import { StreamService } from '../services/stream';

@Module({
  imports: [
    TypeOrmModule.forFeature([Channel]),
    BullModule.registerQueue({ name: TaskQueue.ChannelAddress }),
    HttpModule,
  ],
  controllers: [ChannelController],
  providers: [
    GetChannelService,
    ChannelService,
    BlockscoutAdapterService,
    StreamService,
  ],
})
export class ChannelModule {}
