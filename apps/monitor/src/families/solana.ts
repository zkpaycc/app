import type { RpcProviderPool } from '@app/chain';
import {
  parseSolanaAddress,
  parseSolanaLogLines,
} from '@zkpay/family-solana';
import {
  buildSolanaDeferredSource,
  buildSolanaDeltaSource,
  type BlockHeader,
  type BlockRef,
  type CandidateTransfer,
  type FamilyAdapter,
  type PolledAddressBatch,
  type SweepFact,
  type WatchSet,
} from './adapter.js';

interface SolanaSigEntry {
  readonly signature: string;
  readonly slot: number;
  readonly err: unknown;
  readonly blockTime?: number | null;
}

interface SolanaTokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner?: string;
  readonly uiTokenAmount: { readonly amount: string };
}

interface SolanaTxResponse {
  readonly slot: number;
  readonly blockTime?: number | null;
  readonly transaction?: {
    readonly message?: {
      readonly accountKeys?: Array<string | { readonly pubkey: string }>;
    };
  };
  readonly meta?: {
    readonly err: unknown;
    readonly preBalances?: readonly number[];
    readonly postBalances?: readonly number[];
    readonly preTokenBalances?: readonly SolanaTokenBalance[];
    readonly postTokenBalances?: readonly SolanaTokenBalance[];
    readonly logMessages?: readonly string[];
  } | null;
}

function extractAccountKeys(tx: SolanaTxResponse): string[] {
  const keys = tx.transaction?.message?.accountKeys ?? [];
  return keys.map((k) => (typeof k === 'string' ? k : k.pubkey));
}

export interface SolanaMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
}

/**
 * Solana address-poller monitor adapter (`MON-07`, `SWP-05`, `D-89`):
 * - Polls watched deposit PDAs, ATAs, and digest reference keys via `getSignaturesForAddress`
 *   with `before` pagination and pruned-`until` fallback.
 * - Reads `getTransaction` with `maxSupportedTransactionVersion: 1`.
 * - Rejects failed txs (`meta.err !== null`), computes positive SOL & SPL token deltas (`delta:<account>`),
 *   and parses `Program data:` `zkpay.swept` / `zkpay.deferred` records via `@zkpay/family-solana`.
 */
export class SolanaMonitorAdapter implements FamilyAdapter {
  readonly family = 'solana';
  readonly network: string;
  readonly mode = 'address_poller' as const;

  private readonly pool: RpcProviderPool;
  private readonly nativeAssetId: string;

  constructor(options: SolanaMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.nativeAssetId = `${options.network}/slip44:501`;
  }

  async tip(): Promise<BlockRef> {
    const { value: slot } = await this.pool.jsonRpc<number>(
      'getSlot',
      [{ commitment: 'confirmed' }],
      { methodClass: 'head' },
    );
    return { number: BigInt(slot), hash: `slot:${String(slot)}` };
  }

  async finalHead(): Promise<BlockRef> {
    const { value: slot } = await this.pool.jsonRpc<number>(
      'getSlot',
      [{ commitment: 'finalized' }],
      { methodClass: 'head' },
    );
    return { number: BigInt(slot), hash: `slot:${String(slot)}` };
  }

  block(): Promise<BlockHeader | null> {
    return Promise.resolve(null);
  }

  private async fetchSignatures(
    address: string,
    commitment: 'confirmed' | 'finalized',
    until?: string,
  ): Promise<SolanaSigEntry[]> {
    const collected: SolanaSigEntry[] = [];
    let before: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const cfg: Record<string, unknown> = { commitment, limit: 100 };
      if (before !== undefined) cfg['before'] = before;
      if (until !== undefined) cfg['until'] = until;

      let batch: SolanaSigEntry[];
      try {
        const res = await this.pool.jsonRpc<SolanaSigEntry[]>(
          'getSignaturesForAddress',
          [address, cfg],
          { methodClass: 'block' },
        );
        batch = res.value;
      } catch {
        // Handle pruned `until` signature by retrying without `until` once
        if (until !== undefined && page === 0) {
          const fallback = await this.pool.jsonRpc<SolanaSigEntry[]>(
            'getSignaturesForAddress',
            [address, { commitment, limit: 100 }],
            { methodClass: 'block' },
          );
          batch = fallback.value;
        } else {
          break;
        }
      }

      if (batch.length === 0) break;
      collected.push(...batch);
      if (batch.length < 100) break;
      before = batch[batch.length - 1]?.signature;
      if (before === undefined) break;
    }

    // Reverse to chronological oldest-first order
    return collected.reverse();
  }

  private async parseTransaction(
    sig: SolanaSigEntry,
    commitment: 'confirmed' | 'finalized',
    watch: WatchSet,
  ): Promise<{ readonly transfers: CandidateTransfer[]; readonly sweepFacts: SweepFact[] }> {
    if (sig.err !== null && sig.err !== undefined) {
      return { transfers: [], sweepFacts: [] };
    }

    const { value: tx } = await this.pool.jsonRpc<SolanaTxResponse | null>(
      'getTransaction',
      [
        sig.signature,
        {
          commitment,
          encoding: 'jsonParsed',
          maxSupportedTransactionVersion: 1,
        },
      ],
      { methodClass: 'block' },
    );

    if (tx === null || tx.meta === null || tx.meta === undefined || tx.meta.err !== null) {
      return { transfers: [], sweepFacts: [] };
    }

    const keys = extractAccountKeys(tx);
    const blockTime = new Date(((tx.blockTime ?? sig.blockTime) ?? Math.floor(Date.now() / 1000)) * 1000);
    const blockNumber = BigInt(tx.slot);
    const blockHash = `slot:${String(tx.slot)}`;
    const feePayer = keys[0];

    const transfers: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];

    // 1. Parse zkpay.swept / zkpay.deferred records from Program data logs (`SWP-05`)
    const parsedLogs = parseSolanaLogLines(tx.meta.logMessages ?? []);
    const isSweepTx = parsedLogs.length > 0;

    // 2. Native SOL balance deltas on watched deposit PDAs
    const preBal = tx.meta.preBalances ?? [];
    const postBal = tx.meta.postBalances ?? [];
    for (let i = 0; i < keys.length; i += 1) {
      const addr = keys[i];
      if (addr === undefined) continue;
      const watched = watch.lookup(addr);
      if (watched === undefined || watched.deposit !== addr) continue;

      const delta = BigInt(postBal[i] ?? 0) - BigInt(preBal[i] ?? 0);
      if (delta > 0n) {
        transfers.push({
          network: this.network,
          txHash: sig.signature,
          source: buildSolanaDeltaSource(addr),
          blockNumber,
          blockHash,
          blockTime,
          deposit: watched.deposit,
          depositBytes: watched.depositBytes,
          ...(feePayer !== undefined ? { from: `${this.network}:${feePayer}` } : {}),
          asset: this.nativeAssetId,
          amount: delta,
          succeeded: true,
          internal: isSweepTx,
          method: 'delta',
        });
      }
    }

    // 3. SPL token balance deltas on watched ATAs
    const preTokMap = new Map<string, { mint: string; amount: bigint }>();
    for (const tb of tx.meta.preTokenBalances ?? []) {
      const acc = keys[tb.accountIndex];
      if (acc !== undefined) {
        preTokMap.set(`${acc}\0${tb.mint}`, {
          mint: tb.mint,
          amount: BigInt(tb.uiTokenAmount.amount),
        });
      }
    }

    for (const tb of tx.meta.postTokenBalances ?? []) {
      const acc = keys[tb.accountIndex];
      if (acc === undefined) continue;
      const watched = watch.lookup(acc);
      if (watched === undefined) continue;

      const prev = preTokMap.get(`${acc}\0${tb.mint}`)?.amount ?? 0n;
      const curr = BigInt(tb.uiTokenAmount.amount);
      const delta = curr - prev;
      if (delta > 0n) {
        transfers.push({
          network: this.network,
          txHash: sig.signature,
          source: buildSolanaDeltaSource(acc),
          blockNumber,
          blockHash,
          blockTime,
          deposit: watched.deposit,
          depositBytes: watched.depositBytes,
          ...(feePayer !== undefined ? { from: `${this.network}:${feePayer}` } : {}),
          asset: `${this.network}/token:${tb.mint}`,
          amount: delta,
          succeeded: true,
          internal: isSweepTx,
          method: 'delta',
        });
      }
    }

    // 4. Emit sweep facts at finality from parsed program logs
    if (commitment === 'finalized') {
      const watchedByDigest = new Map(watch.all().map((w) => [w.digest.toString('hex'), w]));
      for (const rec of parsedLogs) {
        const watched = watchedByDigest.get(rec.digestHex.toLowerCase());
        if (watched === undefined) continue;
        const depositAddr = watched.deposit;
        const depositBytes = parseSolanaAddress(depositAddr);
        const assetCaip19 = rec.isNative ? this.nativeAssetId : `${this.network}/token:${rec.mint}`;

        if (rec.kind === 'swept') {
          sweepFacts.push({
            network: this.network,
            txHash: sig.signature,
            source: buildSolanaDeltaSource(depositAddr),
            blockNumber,
            blockHash,
            blockTime,
            deposit: depositAddr,
            depositBytes,
            asset: assetCaip19,
            kind: 'swept',
            merchantAmount: rec.merchantAmount,
            feeAmount: rec.fee,
            feeTo: rec.feeTo,
            ...(feePayer !== undefined ? { sweptBy: feePayer } : {}),
          });
        } else {
          sweepFacts.push({
            network: this.network,
            txHash: sig.signature,
            source: buildSolanaDeferredSource(depositAddr),
            blockNumber,
            blockHash,
            blockTime,
            deposit: depositAddr,
            depositBytes,
            asset: assetCaip19,
            kind: 'deferred',
            merchantAmount: rec.amountHeld,
            feeAmount: 0n,
            ...(feePayer !== undefined ? { sweptBy: feePayer } : {}),
          });
        }
      }
    }

    return { transfers, sweepFacts };
  }

  async poll(
    address: string,
    sinceFinalizedSignature: string | undefined,
    watch: WatchSet,
  ): Promise<PolledAddressBatch> {
    const [confirmedSigs, finalizedSigs] = await Promise.all([
      this.fetchSignatures(address, 'confirmed', sinceFinalizedSignature),
      this.fetchSignatures(address, 'finalized', sinceFinalizedSignature),
    ]);

    const finalizedSet = new Set(finalizedSigs.map((s) => s.signature));
    const transfers: CandidateTransfer[] = [];
    const finalizedTransfers: CandidateTransfer[] = [];
    const finalizedSweepFacts: SweepFact[] = [];

    for (const sig of confirmedSigs) {
      if (finalizedSet.has(sig.signature)) continue;
      const parsed = await this.parseTransaction(sig, 'confirmed', watch);
      transfers.push(...parsed.transfers);
    }

    for (const sig of finalizedSigs) {
      const parsed = await this.parseTransaction(sig, 'finalized', watch);
      finalizedTransfers.push(...parsed.transfers);
      finalizedSweepFacts.push(...parsed.sweepFacts);
    }

    const newestSig = confirmedSigs[confirmedSigs.length - 1]?.signature;
    const newestFinSig = finalizedSigs[finalizedSigs.length - 1]?.signature;

    return {
      transfers,
      finalizedTransfers,
      finalizedSweepFacts,
      ...(newestSig !== undefined ? { newestSignature: newestSig } : {}),
      ...(newestFinSig !== undefined ? { newestFinalizedSignature: newestFinSig } : {}),
    };
  }
}
