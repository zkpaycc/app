import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { getChainConfigOrThrow, TokenCategory, Transaction } from '@zkpay/core';
import { map, catchError } from 'rxjs/operators';
import { of } from 'rxjs';

interface TokenTransfer {
  block_number: number;
  transaction_hash: string;
  token: { address: string };
  from: { hash: string };
  to: { hash: string };
  total: { value: string };
  timestamp: string;
}

interface NativeTransaction {
  block_number: number;
  hash: string;
  value: string;
  from: { hash: string };
  to: { hash: string };
  timestamp: string;
}

@Injectable()
export class BlockscoutAdapterService {
  private readonly logger = new Logger(BlockscoutAdapterService.name);

  constructor(private readonly httpService: HttpService) {}

  async getTransactions(
    chainId: number,
    address: string,
    tokenAddress?: string
  ): Promise<Transaction[]> {
    if (!address) {
      this.logger.warn(`Address is empty, skip`);
      return [];
    }

    let apiUrl: string;
    try {
      apiUrl = this.buildApiUrl(chainId, address, tokenAddress);
    } catch (error) {
      this.logger.error(`Failed to build API URL:`, (error as any).message);
      return [];
    }

    try {
      const response = await firstValueFrom(
        this.httpService.get(apiUrl).pipe(
          map((response) => response.data),
          map((data: { items: NativeTransaction[] | TokenTransfer[] }) =>
            this.processTransactions(data, address, tokenAddress)
          ),
          catchError((error) => {
            this.logger.error(
              `Failed to fetch transactions:`,
              (error as any).message
            );
            return of([]);
          })
        )
      );
      return response || [];
    } catch (error) {
      this.logger.error(
        `Unexpected error fetching transactions:`,
        (error as any).message
      );
      return [];
    }
  }

  private buildApiUrl(
    chainId: number,
    address: string,
    tokenAddress?: string
  ): string {
    const config = getChainConfigOrThrow(chainId);
    const baseUrl = `${config.explorer.url}/api/v2/addresses/${address}`;

    if (tokenAddress) {
      return `${baseUrl}/token-transfers?token=${tokenAddress}&filter=to&type=ERC-20`;
    }

    return `${baseUrl}/transactions?filter=to`;
  }

  private processTransactions(
    data: { items: NativeTransaction[] | TokenTransfer[] },
    address: string,
    tokenAddress?: string
  ): Transaction[] {
    if (!data?.items || !Array.isArray(data.items)) {
      this.logger.warn(`Invalid response format: ${JSON.stringify(data)}`);
      return [];
    }

    if (tokenAddress) {
      return data.items
        .map((tx) => this.mapTokenTransfer(tx as TokenTransfer, address))
        .filter((tx): tx is Transaction => tx !== null);
    }

    return data.items
      .map((tx) => this.mapTransaction(tx as NativeTransaction, address))
      .filter((tx): tx is Transaction => tx !== null);
  }

  private mapTransaction(
    tx: NativeTransaction,
    address: string
  ): Transaction | null {
    if (tx.to.hash.toLowerCase() != address.toLowerCase()) return null;

    return {
      block: tx.block_number,
      hash: tx.hash,
      from: tx.from.hash,
      to: tx.to.hash,
      amount: tx.value,
      token: { category: TokenCategory.Native },
      timestamp: new Date(tx.timestamp).getTime(),
    };
  }

  private mapTokenTransfer(
    tx: TokenTransfer,
    address: string
  ): Transaction | null {
    if (tx.to.hash.toLowerCase() != address.toLowerCase()) return null;

    return {
      hash: tx.transaction_hash,
      block: tx.block_number,
      from: tx.from.hash,
      to: tx.to.hash,
      amount: tx.total.value,
      token: { address: tx.token.address, category: TokenCategory.ERC20 },
      timestamp: new Date(tx.timestamp).getTime(),
    };
  }
}
