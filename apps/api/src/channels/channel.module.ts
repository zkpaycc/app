import { Module } from '@nestjs/common';
import { ChannelController } from './channel.controller';
import { ChannelService } from './channel.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../models/channel.model';
import { HttpModule } from '@nestjs/axios';
import { BlockscoutAdapterService } from '../adaptors';

@Module({
  imports: [TypeOrmModule.forFeature([Channel]), HttpModule],
  controllers: [ChannelController],
  providers: [ChannelService, BlockscoutAdapterService],
})
export class ChannelModule {}
