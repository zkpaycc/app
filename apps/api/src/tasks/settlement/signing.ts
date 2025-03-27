import { ethers } from 'ethers';

export interface SigningService {
  getAddress(): Promise<string>;
  signMessage(message: string | Uint8Array): Promise<string>;
  signTransaction(transaction: ethers.TransactionRequest): Promise<string>;
}
