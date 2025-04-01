import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BlockchainTransaction } from '../../models';

import { VerifyTransactionTask } from './task';
import { EVMProviderFactory } from '../../services/transaction-parser';

@Module({
  imports: [TypeOrmModule.forFeature([BlockchainTransaction])],
  providers: [EVMProviderFactory, VerifyTransactionTask],
})
export class VerifyTransactionModule {}
