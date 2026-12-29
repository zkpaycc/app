import type { RegistryClient } from '@zkpay/registry';
import { CHAIN_FAMILIES } from './families/index.js';
import type { RpcProviderPool } from './provider-pool.js';

export interface TransactionTransfer {
  readonly asset: string;
  readonly to: string;
  readonly from: string | null;
  readonly amount: bigint;
  readonly source?: string;
}

export interface Transaction {
  readonly network: string;
  readonly txHash: string;
  readonly status: 'succeeded' | 'failed';
  readonly finalized: boolean;
  readonly blockNumber: bigint;
  readonly transfers: readonly TransactionTransfer[];
}

export type GetTransactionResult =
  | { readonly status: 'found'; readonly transaction: Transaction }
  | { readonly status: 'not_found'; readonly headBlock: bigint }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface TransactionLookupContext {
  readonly registry: RegistryClient;
  readonly getPool: (network: string) => RpcProviderPool | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface TransactionReader {
  getTransaction(
    network: string,
    txHash: string,
    signal?: AbortSignal,
  ): Promise<GetTransactionResult>;
}

export async function getTransaction(
  networkId: string,
  txHash: string,
  context: TransactionLookupContext,
): Promise<GetTransactionResult> {
  const { registry, getPool, signal } = context;
  const network = registry.getNetwork(networkId);
  if (network === undefined) {
    return { status: 'unavailable', reason: `unknown_network:${networkId}` };
  }
  const driver = CHAIN_FAMILIES.get(network.family);
  if (driver === undefined) {
    return { status: 'unavailable', reason: `unsupported_family:${network.family}` };
  }
  const pool = getPool(networkId);
  if (pool === undefined) {
    return { status: 'unavailable', reason: `no_rpc_pool:${networkId}` };
  }
  try {
    return await driver.getTransaction({
      network,
      txHash,
      pool,
      registry,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      return { status: 'unavailable', reason: 'aborted' };
    }
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 'unavailable', reason };
  }
}

export interface CreateTransactionReaderOptions {
  readonly registry: RegistryClient;
  readonly pools: ReadonlyMap<string, RpcProviderPool>;
}

export function createTransactionReader({
  registry,
  pools,
}: CreateTransactionReaderOptions): TransactionReader {
  return {
    getTransaction(network, txHash, signal) {
      return getTransaction(network, txHash, {
        registry,
        getPool: (caip2) => pools.get(caip2),
        signal,
      });
    },
  };
}
