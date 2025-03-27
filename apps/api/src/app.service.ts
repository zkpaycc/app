import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OperationWalletService } from './services/operation-wallet';

@Injectable()
export class AppService {
  constructor(
    private readonly config: ConfigService,
    private readonly walletService: OperationWalletService
  ) {}

  async getAppInfo() {
    return {
      version: this.getAppVersion(),
      operation: await this.walletService.getAddress(),
    };
  }

  getAppVersion() {
    const version = this.config.get('VERSION') || '0.1.0';
    const codeVersion = this.config.get('CODE_VERSION') || '0000';
    return version + '-' + codeVersion;
  }
}
