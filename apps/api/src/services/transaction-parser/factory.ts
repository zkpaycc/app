import { getProvider } from '@zkpay/core';
import { TransactionParser } from './type';
import {
  ERC20TransactionParser,
  EVMTransactionParser,
  NativeTransactionParser,
} from './evm';
import { Injectable } from '@nestjs/common';
import { ethers } from 'ethers';

@Injectable()
export class EVMProviderFactory {
  issue(chainId: number): ethers.JsonRpcProvider {
    return getProvider(chainId) as any;
  }
}

@Injectable()
export class TransactionParserFactory {
  constructor(private readonly factory: EVMProviderFactory) {}

  issue(chainId: number): TransactionParser {
    const provider = this.factory.issue(chainId);

    const erc20Parser = new ERC20TransactionParser(provider);
    const nativeParser = new NativeTransactionParser();
    return new EVMTransactionParser(provider, nativeParser, erc20Parser);
  }
}
