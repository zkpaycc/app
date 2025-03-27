import { Injectable } from '@nestjs/common';
import { OperationWalletService } from '../../services/operation-wallet';
import { getProvider, Vault } from '@zkpay/core';
import { EVMSignerAdapter } from './signer.adapter';

@Injectable()
export class VaultFactory {
  constructor(private readonly wallet: OperationWalletService) {}

  issue(chainId: number): Vault {
    const signer = new EVMSignerAdapter(
      this.wallet,
      getProvider(chainId) as any
    );

    return new Vault(signer as any);
  }
}
