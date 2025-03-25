import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Wallet } from 'ethers';

@Injectable()
export class AppService {
  constructor(private readonly config: ConfigService) {}

  async getAppInfo() {
    return {
      version: this.getAppVersion(),
      operation: this.getOperationWallet(),
    };
  }

  getAppVersion() {
    const main = '0.1.0';
    const suffix = process.env.CODE_VERSION
      ? `-${process.env.CODE_VERSION}`
      : '';
    return main + suffix;
  }

  getOperationWallet() {
    const mnemonic = this.config.getOrThrow('MNEMONIC_PHRASE');
    const wallet = Wallet.fromPhrase(mnemonic);
    return wallet.address;
  }
}
