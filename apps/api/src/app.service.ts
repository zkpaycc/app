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
    const version = this.config.get('VERSION') || '0.1.0';
    const codeVersion = this.config.get('CODE_VERSION') || '0000';
    return version + '-' + codeVersion;
  }

  getOperationWallet() {
    const mnemonic = this.config.getOrThrow('MNEMONIC_PHRASE');
    const wallet = Wallet.fromPhrase(mnemonic);
    return wallet.address;
  }
}
