import { Transaction } from '@zkpay/core';

export interface TransactionParser {
  parse(blockNumber: number): Promise<Transaction[]>;
}
