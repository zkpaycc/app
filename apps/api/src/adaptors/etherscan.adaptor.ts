import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { Transaction } from '@zkpay/core';
import { map, catchError } from 'rxjs/operators';
import { of } from 'rxjs';

@Injectable()
export class EtherscanAdapterService {
  private readonly logger = new Logger(EtherscanAdapterService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly httpService: HttpService
  ) {}

  getTransactions(
    chainId: number,
    address: string,
    tokenAddress?: string
  ): Promise<Transaction[]> {
    let apiUrl: string;
    try {
      apiUrl = this.getAPIUrl(chainId, address, tokenAddress);
    } catch (error) {
      this.logger.error('Error generating API URL:', error);
      return Promise.resolve([]);
    }

    return firstValueFrom(
      this.httpService.get(apiUrl).pipe(
        map((response) => (response as any).data),
        map((data) => {
          if (!data.result) {
            return [];
          }
          return data.result
            .filter((tx: any) => tx.to.toLowerCase() === address.toLowerCase())
            .map((tx: any) => ({
              hash: tx.hash,
              amount: tx.value,
              timestamp: Number(tx.timeStamp) * 1000,
              block: Number(tx.blockNumber),
            }));
        }),
        catchError((error) => {
          this.logger.error(
            'Error fetching transactions from Etherscan:',
            error
          );
          return of([]);
        })
      )
    );
  }

  private getAPIUrl(
    chainId: number,
    address: string,
    tokenAddress?: string
  ): string {
    const apiKey = this.config.getOrThrow('ETHERSCAN_KEY');
    const baseUrl = this.getBaseUrl(chainId);
    if (tokenAddress) {
      return `${baseUrl}?module=account&action=tokentx&contractaddress=${tokenAddress}&address=${address}&sort=desc&apikey=${apiKey}`;
    }
    return `${baseUrl}?module=account&action=txlist&address=${address}&sort=desc&apikey=${apiKey}`;
  }

  private getBaseUrl(chainId: number): string {
    const network = this.getSubDomain(chainId);
    return `https://${network}.etherscan.io/api`;
  }

  private getSubDomain(chainId: number): string {
    switch (chainId) {
      case 1:
        return 'api';
      case 11155111:
        return 'api-sepolia';
      case 17000:
        return 'api-holesky';
      default:
        throw new Error(`${chainId} not supported!`);
    }
  }
}
