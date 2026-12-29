import { finalityOf } from '../finality.js';
import { callJsonRpc } from '../json-rpc.js';
import type { GetTransactionResult, TransactionTransfer } from '../transaction.js';
import type { GetTransactionContext } from './contract.js';

interface SolanaAccountKey {
  readonly pubkey: string;
}

interface SolanaTokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner?: string;
  readonly programId?: string;
  readonly uiTokenAmount?: { readonly amount?: string };
}

interface SolanaRpcTransaction {
  readonly slot: number;
  readonly transaction?: {
    readonly message?: {
      readonly accountKeys?: readonly (string | SolanaAccountKey)[];
    };
  };
  readonly meta?: {
    readonly err: unknown;
    readonly fee?: number;
    readonly preBalances?: readonly number[];
    readonly postBalances?: readonly number[];
    readonly preTokenBalances?: readonly SolanaTokenBalance[];
    readonly postTokenBalances?: readonly SolanaTokenBalance[];
    readonly loadedAddresses?: {
      readonly writable?: readonly string[];
      readonly readonly?: readonly string[];
    };
  } | null;
}

interface SignatureStatusValue {
  readonly slot: number;
  readonly confirmationStatus?: 'processed' | 'confirmed' | 'finalized' | null;
  readonly err: unknown;
}

/** Pure generic Solana transaction lookup — zero zkpay business logic. */
export async function getSolanaTransaction({
  network,
  txHash,
  pool,
  registry,
  confirmations,
  signal,
}: GetTransactionContext): Promise<GetTransactionResult> {
  const { caip2 } = network;
  const finality = finalityOf(registry, caip2, confirmations);
  const nativeAsset =
    registry
      .getSnapshot()
      .assets.find((asset) => asset.network === caip2 && asset.standard === 'native')?.id ??
    `${caip2}/slip44:501`;

  const withSignal = (providerSignal: AbortSignal): AbortSignal =>
    signal === undefined ? providerSignal : AbortSignal.any([providerSignal, signal]);

  const tx = await pool.read<SolanaRpcTransaction | null>(
    'getTransaction',
    {
      methodClass: 'transaction',
      requireTransport: 'json-rpc',
      isInconclusive: (value) => value === null,
    },
    (provider, providerSignal) =>
      callJsonRpc<SolanaRpcTransaction | null>(
        provider,
        'getTransaction',
        [txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }],
        withSignal(providerSignal),
      ),
  );

  if (tx === null) {
    const slot = await pool.read<number>(
      'getSlot',
      { methodClass: 'head', requireTransport: 'json-rpc' },
      (provider, providerSignal) =>
        callJsonRpc<number>(provider, 'getSlot', [{ commitment: 'confirmed' }], withSignal(providerSignal)),
    );
    return { status: 'not_found', headBlock: BigInt(slot) };
  }

  const slot = BigInt(tx.slot);
  const succeeded = tx.meta?.err === null;
  const finalized = await isSolanaTxFinalized(txHash, slot, finality, pool, withSignal);
  const transfers = succeeded ? extractSolanaTransfers(tx, caip2, nativeAsset) : [];

  return {
    status: 'found',
    transaction: {
      network: caip2,
      txHash,
      status: succeeded ? 'succeeded' : 'failed',
      finalized,
      blockNumber: slot,
      transfers,
    },
  };
}

async function isSolanaTxFinalized(
  txHash: string,
  txSlot: bigint,
  finality: { readonly tag: string; readonly depth: bigint },
  pool: GetTransactionContext['pool'],
  withSignal: (providerSignal: AbortSignal) => AbortSignal,
): Promise<boolean> {
  if (finality.depth > 0n) {
    const currentSlot = await pool.read<number>(
      'getSlot',
      { methodClass: 'finality', requireTransport: 'json-rpc' },
      (provider, providerSignal) =>
        callJsonRpc<number>(provider, 'getSlot', [{ commitment: 'confirmed' }], withSignal(providerSignal)),
    );
    return BigInt(currentSlot) >= txSlot + finality.depth;
  }
  const { value } = await pool.read<{ readonly value: readonly (SignatureStatusValue | null)[] }>(
    'getSignatureStatuses',
    { methodClass: 'finality', requireTransport: 'json-rpc' },
    (provider, providerSignal) =>
      callJsonRpc<{ readonly value: readonly (SignatureStatusValue | null)[] }>(
        provider,
        'getSignatureStatuses',
        [[txHash], { searchTransactionHistory: true }],
        withSignal(providerSignal),
      ),
  );
  const status = value[0];
  if (status === null || status === undefined) return false;
  if (finality.tag === 'confirmed') {
    return status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized';
  }
  return status.confirmationStatus === 'finalized';
}

function extractSolanaTransfers(
  tx: SolanaRpcTransaction,
  network: string,
  nativeAsset: string,
): TransactionTransfer[] {
  const meta = tx.meta;
  const rawKeys = tx.transaction?.message?.accountKeys ?? [];
  if (meta === null || meta === undefined) return [];

  const keys = [
    ...rawKeys.map((entry) => (typeof entry === 'string' ? entry : entry.pubkey)),
    ...(meta.loadedAddresses?.writable ?? []),
    ...(meta.loadedAddresses?.readonly ?? []),
  ];
  const transfers: TransactionTransfer[] = [];

  const fee = BigInt(meta.fee ?? 0);
  const preBalances = meta.preBalances ?? [];
  const postBalances = meta.postBalances ?? [];
  for (let i = 0; i < Math.min(keys.length, preBalances.length, postBalances.length); i += 1) {
    const account = keys[i];
    const pre = preBalances[i];
    const post = postBalances[i];
    if (account === undefined || pre === undefined || post === undefined) continue;
    // Account 0 is Solana's transaction fee payer; add back meta.fee so the reported transfer
    // reflects gross native lamports credited during execution rather than net-of-fee balance.
    const delta = BigInt(post) - BigInt(pre) + (i === 0 ? fee : 0n);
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

  const preTokenByIndex = new Map<number, bigint>();
  for (const entry of meta.preTokenBalances ?? []) {
    preTokenByIndex.set(entry.accountIndex, BigInt(entry.uiTokenAmount?.amount ?? '0'));
  }
  for (const entry of meta.postTokenBalances ?? []) {
    const after = BigInt(entry.uiTokenAmount?.amount ?? '0');
    const before = preTokenByIndex.get(entry.accountIndex) ?? 0n;
    const delta = after - before;
    if (delta <= 0n || entry.owner === undefined) continue;
    transfers.push({
      asset: `${network}/token:${entry.mint}`,
      to: entry.owner,
      from: keys[0] ?? null,
      amount: delta,
      source: 'token-balance',
    });
  }

  return transfers;
}
