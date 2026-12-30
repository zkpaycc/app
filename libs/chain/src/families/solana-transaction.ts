import { nativeAssetId } from '@zkpay/core';
import { finalityOf } from '../finality.js';
import { callJsonRpc } from '../json-rpc.js';
import { reachesHeight } from '../reaches-height.js';
import type { GetTransactionResult, TransactionTransfer } from '../transaction.js';
import type { GetTransactionContext } from './contract.js';

export const SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION = 1;

const NON_NEGATIVE_INTEGER_TEXT = /^\d+$/;

interface SolanaTokenBalance {
  readonly accountIndex?: number;
  readonly mint?: string;
  readonly owner?: string;
  readonly programId?: string;
  readonly uiTokenAmount?: { readonly amount?: string };
}

interface SolanaRpcMeta {
  readonly err?: unknown;
  readonly fee?: number;
  readonly preBalances?: readonly number[];
  readonly postBalances?: readonly number[];
  readonly preTokenBalances?: readonly SolanaTokenBalance[] | null;
  readonly postTokenBalances?: readonly SolanaTokenBalance[] | null;
  readonly loadedAddresses?: {
    readonly writable?: readonly string[];
    readonly readonly?: readonly string[];
  };
}

interface SolanaRpcTransaction {
  readonly slot?: number;
  readonly version?: 'legacy' | number;
  readonly transaction?: {
    readonly message?: {
      readonly accountKeys?: readonly string[];
    };
  };
  readonly meta?: SolanaRpcMeta | null;
}

interface SignatureStatusValue {
  readonly slot?: number;
  readonly confirmationStatus?: 'processed' | 'confirmed' | 'finalized' | null;
  readonly err?: unknown;
}

interface ParsedSolanaTransaction {
  readonly slot: bigint;
  readonly succeeded: boolean;
  readonly transfers: readonly TransactionTransfer[];
}

export async function getSolanaTransaction({
  network,
  txHash,
  pool,
  registry,
  signal,
}: GetTransactionContext): Promise<GetTransactionResult> {
  const { caip2 } = network;
  const finality = finalityOf(registry, caip2);
  const nativeAsset =
    registry.getNativeAsset(caip2)?.id ?? nativeAssetId('solana', caip2) ?? `${caip2}/slip44:501`;

  const withSignal = (providerSignal: AbortSignal): AbortSignal =>
    signal === undefined ? providerSignal : AbortSignal.any([providerSignal, signal]);

  const tx = await pool.read<ParsedSolanaTransaction | null>(
    'getTransaction',
    {
      methodClass: 'transaction',
      requireTransport: 'json-rpc',
      isInconclusive: (value) => value === null,
    },
    async (provider, providerSignal) => {
      const raw = await callJsonRpc<SolanaRpcTransaction | null>(
        provider,
        'getTransaction',
        [
          txHash,
          {
            encoding: 'json',
            maxSupportedTransactionVersion: SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION,
            commitment: 'confirmed',
          },
        ],
        withSignal(providerSignal),
      );
      if (raw === null) return null;
      return parseSolanaTransaction(raw, txHash, caip2, nativeAsset);
    },
  );

  if (tx === null) {
    const headBlock = await pool.read<bigint>(
      'getSlot',
      { methodClass: 'head', requireTransport: 'json-rpc' },
      async (provider, providerSignal) => {
        const slot = await callJsonRpc<number>(
          provider,
          'getSlot',
          [{ commitment: 'confirmed' }],
          withSignal(providerSignal),
        );
        return toNonNegativeSlot(slot, 'getSlot');
      },
    );
    return { status: 'not_found', headBlock };
  }

  const finalized = await isSolanaTxFinalized(
    txHash,
    tx.slot,
    tx.succeeded,
    finality,
    pool,
    withSignal,
  );

  return {
    status: 'found',
    transaction: {
      network: caip2,
      txHash,
      status: tx.succeeded ? 'succeeded' : 'failed',
      finalized,
      blockNumber: tx.slot,
      transfers: tx.transfers,
    },
  };
}

async function isSolanaTxFinalized(
  txHash: string,
  txSlot: bigint,
  succeeded: boolean,
  finality: { readonly tag: string; readonly depth: bigint },
  pool: GetTransactionContext['pool'],
  withSignal: (providerSignal: AbortSignal) => AbortSignal,
): Promise<boolean> {
  if (finality.depth > 0n) {
    const targetSlot = txSlot + finality.depth;
    const currentSlot = await pool.read<bigint>(
      'getSlot',
      {
        methodClass: 'finality',
        requireTransport: 'json-rpc',
        ...reachesHeight(targetSlot),
      },
      async (provider, providerSignal) => {
        const slot = await callJsonRpc<number>(
          provider,
          'getSlot',
          [{ commitment: 'confirmed' }],
          withSignal(providerSignal),
        );
        return toNonNegativeSlot(slot, 'getSlot');
      },
    );
    return currentSlot >= targetSlot;
  }
  if (finality.tag === 'confirmed') {
    return true;
  }
  return pool.read<boolean>(
    'getSignatureStatuses',
    {
      methodClass: 'finality',
      requireTransport: 'json-rpc',
      isInconclusive: (isFinal) => !isFinal,
    },
    async (provider, providerSignal) => {
      const response = await callJsonRpc<{ readonly value?: readonly (SignatureStatusValue | null)[] }>(
        provider,
        'getSignatureStatuses',
        [[txHash], { searchTransactionHistory: true }],
        withSignal(providerSignal),
      );
      if (!Array.isArray(response.value)) {
        throw new Error(`getSignatureStatuses for ${txHash} did not return a value array`);
      }
      const statuses: readonly (SignatureStatusValue | null)[] = response.value;
      const status = statuses[0];
      if (status === null || status === undefined) return false;
      const statusSlot = toNonNegativeSlot(status.slot, `getSignatureStatuses(${txHash})`);
      return (
        status.confirmationStatus === 'finalized' &&
        statusSlot === txSlot &&
        (status.err === null) === succeeded
      );
    },
  );
}

function parseSolanaTransaction(
  tx: SolanaRpcTransaction,
  txHash: string,
  network: string,
  nativeAsset: string,
): ParsedSolanaTransaction {
  const slot = toNonNegativeSlot(tx.slot, `getTransaction(${txHash})`);
  const meta = tx.meta;
  if (meta === null || meta === undefined) {
    throw new Error(`Solana transaction ${txHash} has no metadata`);
  }
  if (!('err' in meta) || meta.err === undefined) {
    throw new Error(`Solana transaction ${txHash} has no meta.err`);
  }
  if (meta.err !== null) {
    return { slot, succeeded: false, transfers: [] };
  }

  const staticKeys = assertNonEmptyStringArray(
    tx.transaction?.message?.accountKeys,
    `Solana transaction ${txHash} accountKeys`,
  );
  if (staticKeys.length === 0) {
    throw new Error(`Solana transaction ${txHash} has no accountKeys`);
  }
  const writable =
    meta.loadedAddresses?.writable === undefined
      ? []
      : assertNonEmptyStringArray(
          meta.loadedAddresses.writable,
          `Solana transaction ${txHash} loadedAddresses.writable`,
        );
  const readonlyKeys =
    meta.loadedAddresses?.readonly === undefined
      ? []
      : assertNonEmptyStringArray(
          meta.loadedAddresses.readonly,
          `Solana transaction ${txHash} loadedAddresses.readonly`,
        );
  const keys = [...staticKeys, ...writable, ...readonlyKeys];

  const fee = toNonNegativeLamports(meta.fee, `Solana transaction ${txHash} meta.fee`);
  const preBalances = meta.preBalances;
  const postBalances = meta.postBalances;
  if (!Array.isArray(preBalances) || preBalances.length !== keys.length) {
    throw new Error(
      `Solana transaction ${txHash} has mismatched preBalances for ${String(keys.length)} accounts`,
    );
  }
  if (!Array.isArray(postBalances) || postBalances.length !== keys.length) {
    throw new Error(
      `Solana transaction ${txHash} has mismatched postBalances for ${String(keys.length)} accounts`,
    );
  }

  const transfers: TransactionTransfer[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const account = keys[i];
    if (account === undefined) continue;
    const pre = toNonNegativeLamports(
      preBalances[i],
      `Solana transaction ${txHash} preBalances[${String(i)}]`,
    );
    const post = toNonNegativeLamports(
      postBalances[i],
      `Solana transaction ${txHash} postBalances[${String(i)}]`,
    );
    // Account 0 pays the fee, so its balance rose by that much less than it received.
    const delta = post - pre + (i === 0 ? fee : 0n);
    if (delta > 0n) {
      transfers.push({
        asset: nativeAsset,
        to: account,
        from: keys[0] ?? null,
        amount: delta,
        source: 'balance',
      });
    }
  }

  if (!Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) {
    throw new Error(`Solana transaction ${txHash} has no token balance record`);
  }
  const preTokenBalances: readonly SolanaTokenBalance[] = meta.preTokenBalances;
  const postTokenBalances: readonly SolanaTokenBalance[] = meta.postTokenBalances;

  const preTokenByAccountMint = new Map<string, bigint>();
  for (const entry of preTokenBalances) {
    const { key } = validateTokenBalance(entry, keys.length, txHash, 'preTokenBalances');
    preTokenByAccountMint.set(key, toNonNegativeTokenAmount(entry, txHash, 'preTokenBalances'));
  }
  for (const entry of postTokenBalances) {
    const { key, mint } = validateTokenBalance(entry, keys.length, txHash, 'postTokenBalances');
    const { owner } = entry;
    if (typeof owner !== 'string' || owner.length === 0) {
      throw new Error(`Solana transaction ${txHash} postTokenBalances entry has no owner`);
    }
    const after = toNonNegativeTokenAmount(entry, txHash, 'postTokenBalances');
    const before = preTokenByAccountMint.get(key) ?? 0n;
    const delta = after - before;
    if (delta <= 0n) continue;
    transfers.push({
      asset: `${network}/token:${mint}`,
      to: owner,
      from: keys[0] ?? null,
      amount: delta,
      source: 'token-balance',
    });
  }

  return { slot, succeeded: true, transfers };
}

function toNonNegativeSlot(value: unknown, label: string): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid slot for ${label}: ${String(value)}`);
  }
  return BigInt(value);
}

function toNonNegativeLamports(value: unknown, label: string): bigint {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid lamport value for ${label}: ${String(value)}`);
  }
  return BigInt(value);
}

function assertNonEmptyStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected string array for ${label}`);
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error(`Expected non-empty string in ${label}`);
    }
  }
  return value as readonly string[];
}

function validateTokenBalance(
  entry: SolanaTokenBalance,
  keyCount: number,
  txHash: string,
  field: string,
): { readonly key: string; readonly mint: string } {
  const { accountIndex, mint } = entry;
  if (
    typeof accountIndex !== 'number' ||
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex >= keyCount
  ) {
    throw new Error(`Solana transaction ${txHash} ${field} has invalid accountIndex`);
  }
  if (typeof mint !== 'string' || mint.length === 0) {
    throw new Error(`Solana transaction ${txHash} ${field} has invalid mint`);
  }
  return { key: `${String(accountIndex)}:${mint}`, mint };
}

function toNonNegativeTokenAmount(
  entry: SolanaTokenBalance,
  txHash: string,
  field: string,
): bigint {
  const amount = entry.uiTokenAmount?.amount;
  if (typeof amount !== 'string' || !NON_NEGATIVE_INTEGER_TEXT.test(amount)) {
    throw new Error(`Solana transaction ${txHash} ${field} has invalid token amount`);
  }
  return BigInt(amount);
}
