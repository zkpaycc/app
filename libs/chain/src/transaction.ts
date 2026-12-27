import type { RegistryClient } from '@zkpay/registry';
import { CHAIN_FAMILIES } from './families/index.js';
import type { RpcProviderPool } from './provider-pool.js';

/** A single observed native or token credit within an on-chain transaction. */
export interface TransactionTransfer {
  /** CAIP-19 asset identifier. */
  readonly asset: string;
  /** Canonical recipient address. */
  readonly to: string;
  /** Canonical sender address, if observable from the transaction. */
  readonly from: string | null;
  /** Transferred amount in smallest atomic units. */
  readonly amount: bigint;
  /** Optional source locator (e.g. `'tx'`, `'log:0'`, `'balance'`). */
  readonly source?: string;
}

/** Pure chain-agnostic snapshot of a single on-chain transaction. */
export interface Transaction {
  /** CAIP-2 network identifier. */
  readonly network: string;
  readonly txHash: string;
  readonly status: 'succeeded' | 'failed';
  /** Whether the transaction satisfies the network's finality/confirmation policy. */
  readonly finalized: boolean;
  /** Block number, slot, or checkpoint sequence where the transaction landed. */
  readonly blockNumber: bigint;
  /** Observed value/token credits in this transaction. */
  readonly transfers: readonly TransactionTransfer[];
}

export type GetTransactionResult =
  | { readonly status: 'found'; readonly transaction: Transaction }
  | { readonly status: 'not_found'; readonly headBlock: bigint }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface TransactionLookupContext {
  readonly registry: RegistryClient;
  readonly getPool: (network: string) => RpcProviderPool | undefined;
  readonly confirmations?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface TransactionReader {
  getTransaction(
    network: string,
    txHash: string,
    signal?: AbortSignal,
  ): Promise<GetTransactionResult>;
}

/**
 * Public generic blockchain transaction lookup.
 * Routes strictly through `CHAIN_FAMILIES` with zero chain-specific logic or business concepts.
 */
export async function getTransaction(
  networkId: string,
  txHash: string,
  context: TransactionLookupContext,
): Promise<GetTransactionResult> {
  const { registry, getPool, confirmations, signal } = context;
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
      confirmations,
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
  readonly confirmationsByNetwork?: ReadonlyMap<string, number> | undefined;
}

export function createTransactionReader({
  registry,
  pools,
  confirmationsByNetwork,
}: CreateTransactionReaderOptions): TransactionReader {
  return {
    getTransaction(network, txHash, signal) {
      return getTransaction(network, txHash, {
        registry,
        getPool: (caip2) => pools.get(caip2),
        confirmations: confirmationsByNetwork?.get(network),
        signal,
      });
    },
  };
}
