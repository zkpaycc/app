import { Module } from '@nestjs/common';
import { ChannelController } from './channel.controller';
import { ChannelService } from './channel.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../models/channel.model';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { EtherscanAdapterService } from '../adaptors';

@Module({
  imports: [ConfigModule, TypeOrmModule.forFeature([Channel]), HttpModule],
  controllers: [ChannelController],
  providers: [ChannelService, EtherscanAdapterService],
})
export class ChannelModule {}
