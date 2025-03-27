import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HDNodeWallet, TransactionRequest, Wallet } from 'ethers';
import { SigningService } from '../../tasks/settlement';

@Injectable()
export class OperationWalletService implements SigningService {
  private wallet: HDNodeWallet;

  constructor(config: ConfigService) {
    const mnemonic = config.getOrThrow('MNEMONIC_PHRASE');
    this.wallet = Wallet.fromPhrase(mnemonic);
  }

  getAddress() {
    return Promise.resolve(this.wallet.address);
  }

  signMessage(message: string | Uint8Array): Promise<string> {
    return this.wallet.signMessage(message);
  }

  signTransaction(transaction: TransactionRequest): Promise<string> {
    return this.wallet.signTransaction(transaction);
  }
}
