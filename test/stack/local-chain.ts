import type { Snapshot } from '@zkpay/registry';

export type Coin = 'USDC' | 'native';

export interface Transfer {
  readonly to: string;
  readonly coin: Coin;
  readonly amount: bigint;
}

export interface LocalChain {
  readonly network: string;
  readonly family: 'eip155' | 'solana' | 'sui';
  readonly nativeSymbol: string;
  /** More than the threshold from which the worker forwards the coin. */
  readonly nativePrice: bigint;
  readonly node: { readonly url: string; readonly transport: 'json-rpc' | 'grpc' };
  describeIn(registry: Snapshot): Snapshot;
  createWallet(): Promise<string>;
  /** Resolves once the transfer is in a block. */
  pay(transfer: Transfer): Promise<void>;
  balanceOf(holder: string, coin: Coin): Promise<bigint>;
  readFeesSinceStart(coin: Coin): Promise<bigint>;
}
