import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HDNodeWallet, Wallet } from 'ethers';

@Injectable()
export class OperationWalletService {
  private wallet: HDNodeWallet;

  constructor(config: ConfigService) {
    const mnemonic = config.getOrThrow('MNEMONIC_PHRASE');
    this.wallet = Wallet.fromPhrase(mnemonic);
  }

  getAddress() {
    return this.wallet.address;
  }

  sign(message: string | Uint8Array) {
    return this.wallet.signMessageSync(message);
  }
}
