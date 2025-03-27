import { ethers } from 'ethers';
import { SigningService } from './signing.js';

export class EVMSignerAdapter extends ethers.AbstractSigner {
  constructor(private service: SigningService, provider?: ethers.Provider) {
    super(provider);
  }

  getAddress(): Promise<string> {
    return this.service.getAddress();
  }

  signMessage(message: string | Uint8Array): Promise<string> {
    return this.service.signMessage(message);
  }

  signTransaction(transaction: ethers.TransactionRequest): Promise<string> {
    return this.service.signTransaction(transaction);
  }

  signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, Array<ethers.TypedDataField>>,
    value: Record<string, any>
  ): Promise<string> {
    throw new Error(`Method signTypedData not implemented.`);
  }

  connect(provider: ethers.Provider | null): ethers.Signer {
    return new EVMSignerAdapter(this.service, provider || undefined);
  }
}
