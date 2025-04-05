import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import {
  BlockchainTransaction,
  Channel,
  SettlementCheckpoint,
} from '../../models';

import { SettlementTask } from './task';
import { GetChannelService } from '../../services';
import { VaultFactory } from './vault.factory';
import { OperationWalletService } from '../../services/operation-wallet';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      BlockchainTransaction,
      Channel,
      SettlementCheckpoint,
    ]),
  ],
  providers: [
    GetChannelService,
    SettlementTask,
    OperationWalletService,
    VaultFactory,
  ],
})
export class SettlementModule {}
