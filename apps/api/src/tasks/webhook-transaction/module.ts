import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BlockchainTransaction, Channel, WebhookRecord } from '../../models';

import { WebhookTransactionTask } from './task';
import { GetChannelService } from '../../channels';

@Module({
  imports: [
    HttpModule,
    TypeOrmModule.forFeature([BlockchainTransaction, Channel, WebhookRecord]),
  ],
  providers: [GetChannelService, WebhookTransactionTask],
})
export class WebhookTransactionModule {}
