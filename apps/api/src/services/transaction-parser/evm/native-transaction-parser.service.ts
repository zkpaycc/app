import { Injectable } from '@nestjs/common';
import { Block } from 'ethers';

import { TokenCategory, Transaction } from '@zkpay/core';

@Injectable()
export class NativeTransactionParser {
  async parse(block: Block): Promise<Transaction[]> {
    return this.extractDirectTransfers(block);
  }

  extractDirectTransfers(block: Block): Transaction[] {
    return block.prefetchedTransactions.reduce(
      (results: Transaction[], transaction) => {
        // ignore contract transaction for native transaction parser for now
        if (transaction.data?.length > 2) {
          return results;
        }

        // ignore transaction has no destination (contract deployment)
        if (!transaction.to) {
          return results;
        }

        results.push({
          block: block.number,
          hash: transaction.hash,
          from: transaction.from,
          to: transaction.to,
          amount: transaction.value.toString(),
          token: { category: TokenCategory.Native },
          timestamp: block.timestamp,
        });

        return results;
      },
      []
    );
  }
}
