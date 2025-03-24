import { Injectable } from '@nestjs/common';
import { Block, ethers } from 'ethers';

import { TokenCategory, Transaction } from '@zkpay/core';

const erc20TransferEventABI = [
  'event Transfer(address indexed from, address indexed to, uint256 value)', // ERC20
];

export const erc20TransferEventSignature =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const maxAmountLength = 45;

@Injectable()
export class ERC20TransactionParser {
  constructor(private readonly provider: ethers.JsonRpcProvider) {}

  async parse(block: Block): Promise<Transaction[]> {
    const logs = await this.provider.getLogs({
      fromBlock: block.number,
      toBlock: block.number,
      topics: [erc20TransferEventSignature],
    });
    const transferEventTnterface = new ethers.Interface(erc20TransferEventABI);
    return logs.reduce((results: Transaction[], log) => {
      const { address, transactionHash } = log;
      // ignore log that has same signature but different list of params which is not ERC20 transfer
      // e.g: IERC721 transfer has the same signature
      if (log.topics.length != 3) {
        return results;
      }

      const transaction = transferEventTnterface.parseLog(log as any);
      if (!transaction) return results;

      const amount = transaction.args[2].toString();

      // ignore transferring too big amount (overflow)
      if (amount.length > maxAmountLength) {
        return results;
      }

      results.push({
        block: block.number,
        hash: transactionHash,
        from: transaction.args[0],
        to: transaction.args[1],
        amount,
        token: { category: TokenCategory.ERC20, address },
        timestamp: block.timestamp,
      });
      return results;
    }, []);
  }
}
