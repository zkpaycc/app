import { Injectable } from '@nestjs/common';
import { ethers } from 'ethers';

import { TransactionParser } from '../type';

import { ERC20TransactionParser } from './erc20-transaction-parser.service';
import { NativeTransactionParser } from './native-transaction-parser.service';
import { Transaction } from '@zkpay/core';

@Injectable()
export class EVMTransactionParser implements TransactionParser {
  constructor(
    protected readonly provider: ethers.JsonRpcProvider,
    protected readonly nativeTransactionParser: NativeTransactionParser,
    protected readonly erc20TransactionParser: ERC20TransactionParser
  ) {}

  async parse(blockNumber: number): Promise<Transaction[]> {
    const block = await this.provider.getBlock(blockNumber, true);
    if (!block) return [];

    const nativeTransactions = await this.nativeTransactionParser.parse(block);
    const erc20Transactions = await this.erc20TransactionParser.parse(block);

    return nativeTransactions.concat(erc20Transactions);
  }
}
