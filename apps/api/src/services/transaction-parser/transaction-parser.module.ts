import { Module } from '@nestjs/common';
import { EVMProviderFactory, TransactionParserFactory } from './factory';

@Module({
  providers: [EVMProviderFactory, TransactionParserFactory],
  exports: [TransactionParserFactory],
})
export class TransactionParserModule {}
