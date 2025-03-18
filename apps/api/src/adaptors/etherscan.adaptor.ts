import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class EtherscanAdapterService {
  private readonly logger = new Logger(EtherscanAdapterService.name);
  constructor(
    private readonly config: ConfigService,
    private readonly httpService: HttpService
  ) {}

  async getTransactions(
    chainId: number,
    address: string,
    tokenAddress?: string
  ): Promise<
    { hash: string; amount: string; timestamp: number; block: number }[]
  > {
    const apiKey = this.config.getOrThrow('ETHERSCAN_KEY');
    const baseUrl = this.getBaseUrl(chainId);
    let apiUrl: string;

    try {
      if (tokenAddress) {
        // Fetch ERC20 token transactions
        apiUrl = `${baseUrl}?module=account&action=tokentx&contractaddress=${tokenAddress}&address=${address}&sort=desc&apikey=${apiKey}`;
      } else {
        // Fetch native token (ETH) transactions
        apiUrl = `${baseUrl}?module=account&action=txlist&address=${address}&sort=desc&apikey=${apiKey}`;
      }

      const response = await firstValueFrom(this.httpService.get(apiUrl));
      const responseData = (response as any).data;

      if (!responseData.result) {
        return [];
      }

      return responseData.result
        .filter((tx: any) => tx.to.toLowerCase() === address.toLowerCase())
        .map((tx: any) => ({
          hash: tx.hash,
          amount: tx.value,
          timestamp: Number(tx.timeStamp) * 1000, // Convert to milliseconds
          block: Number(tx.blockNumber),
        }));
    } catch (error) {
      this.logger.error('Error fetching transactions from Etherscan:', error);
      return [];
    }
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
