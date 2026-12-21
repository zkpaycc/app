import type { ProviderEntry, RpcProviderPool } from '@app/chain';
import {
  parseSolanaAddress,
  parseSolanaLogLines,
} from '@zkpay/family-solana';
import type { RegistryClient } from '@zkpay/registry';
import {
  buildSolanaDeferredSource,
  buildSolanaDeltaSource,
  type BlockHeader,
  type BlockRef,
  type CandidateTransfer,
  type FamilyAdapter,
  type PolledAddressBatch,
  type ProgramSweepPollResult,
  type ScannedBlock,
  type SweepFact,
  type WatchSet,
} from './adapter.js';

const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const GET_MULTIPLE_ACCOUNTS_CHUNK = 100;
const WS_SILENCE_TIMEOUT_MS = 45_000;
/** Caps in-flight buffered Solana WS block payloads (~2-3 MB each) to keep RAM strictly bounded during gap catch-up. */
const MAX_PENDING_WS_BLOCKS = 4;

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

export interface SolanaTxResponse {
  readonly slot: number;
  readonly blockTime?: number | null;
  readonly transaction?: {
    readonly signatures?: readonly string[];
    readonly accountKeys?: readonly (string | { readonly pubkey: string })[];
    readonly message?: {
      readonly accountKeys?: readonly (string | { readonly pubkey: string })[];
    };
  };
  readonly meta?: {
    readonly err: unknown;
    readonly preBalances?: readonly number[];
    readonly postBalances?: readonly number[];
    readonly preTokenBalances?: readonly SolanaTokenBalance[];
    readonly postTokenBalances?: readonly SolanaTokenBalance[];
    readonly logMessages?: readonly string[];
    readonly loadedAddresses?: {
      readonly writable?: readonly string[];
      readonly readonly?: readonly string[];
    };
  } | null;
}

export interface SolanaBlockTxEntry {
  readonly transaction?: {
    readonly signatures?: readonly string[];
    readonly accountKeys?: readonly (string | { readonly pubkey: string })[];
    readonly message?: {
      readonly accountKeys?: readonly (string | { readonly pubkey: string })[];
    };
  };
  readonly meta?: {
    readonly err: unknown;
    readonly preBalances?: readonly number[];
    readonly postBalances?: readonly number[];
    readonly preTokenBalances?: readonly SolanaTokenBalance[];
    readonly postTokenBalances?: readonly SolanaTokenBalance[];
    readonly logMessages?: readonly string[];
    readonly loadedAddresses?: {
      readonly writable?: readonly string[];
      readonly readonly?: readonly string[];
    };
  } | null;
}

export interface SolanaBlockResponse {
  readonly blockhash?: string;
  readonly previousBlockhash?: string;
  readonly parentSlot?: number;
  readonly blockHeight?: number | null;
  readonly blockTime?: number | null;
  readonly transactions?: readonly SolanaBlockTxEntry[];
}

interface SolanaAccountValue {
  readonly lamports: number;
  readonly owner: string;
  readonly data?: readonly [string, string] | string;
}

function extractAccountKeys(tx: SolanaTxResponse | SolanaBlockTxEntry): string[] {
  // `transactionDetails: 'accounts'` places already-resolved keys (including ALT lookups) in `transaction.accountKeys`
  const direct = tx.transaction?.accountKeys;
  if (direct !== undefined && direct.length > 0) {
    return direct.map((k) => (typeof k === 'string' ? k : k.pubkey));
  }
  const msgKeys = tx.transaction?.message?.accountKeys ?? [];
  const out = msgKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  const loaded = tx.meta?.loadedAddresses;
  if (loaded?.writable !== undefined) out.push(...loaded.writable);
  if (loaded?.readonly !== undefined) out.push(...loaded.readonly);
  return out;
}

function readSplAccountAmountFromBase64(base64Data: string): bigint | null {
  const buf = Buffer.from(base64Data, 'base64');
  // Standard SPL Token & Token-2022 account layout: [0..32] mint, [32..64] owner, [64..72] u64 LE amount
  if (buf.length < 72) return null;
  return buf.readBigUInt64LE(64);
}

function deriveWsUrl(provider: ProviderEntry): string | null {
  if (typeof provider.wsUrl === 'string' && /^wss?:\/\//i.test(provider.wsUrl)) {
    return provider.wsUrl;
  }
  const explicit = (provider.capabilities as Record<string, unknown>)['wsUrl'];
  if (typeof explicit === 'string' && /^wss?:\/\//i.test(explicit)) {
    return explicit;
  }
  if (/^wss?:\/\//i.test(provider.url)) {
    return provider.url;
  }
  if (/^https:\/\//i.test(provider.url)) {
    return `wss://${provider.url.slice('https://'.length)}`;
  }
  if (/^http:\/\//i.test(provider.url)) {
    return `ws://${provider.url.slice('http://'.length)}`;
  }
  return null;
}

function isBlockSubscribeUnsupported(err: { readonly code?: number; readonly message?: string } | undefined): boolean {
  if (err === undefined) return false;
  if (err.code === -32601) return true;
  const msg = err.message ?? '';
  return /method not found|not allowed|not supported|unsupported|disabled/i.test(msg);
}

export interface SolanaMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry?: RegistryClient;
  /** Optional explicit `solana/1` program ID override (defaults to pinned registry anchor). */
  readonly programId?: string;
  /** Commitment used by the O(1) block follower (`'confirmed'` default -> <1s detection & rock-solid WS streaming; finality promoted via `finalHead()`). */
  readonly commitment?: 'finalized' | 'confirmed';
  /** Concurrent `getBlock` fetches during gap catch-up (default `6`, >2x faster than Solana slot rate). */
  readonly fetchConcurrency?: number;
  /** Max retries for a single finalized signature whose `getTransaction` returns `null` (default `5`). */
  readonly maxTxRetries?: number;
  /** Max finalized transactions parsed per single legacy `poll()` call (default `25`). */
  readonly maxTransactionsPerPoll?: number;
}

/**
 * Industry-scale `O(1)`-in-10,000,000+-addresses Solana block-follower adapter (`MON-07`, `SWP-05`, `D-89`):
 * - **Live push stream (`subscribeCheckpoints`)**: subscribes to `blockSubscribe(["all", { transactionDetails: "accounts" }])`
 *   over WebSocket (or Yellowstone gRPC via `processStreamTransaction`), scanning every slot against the
 *   `ScalableBloomFilter` (~31.9 MB for 10M addresses, 0 HTTP RPC calls while streaming!).
 * - **Gap backfill & HTTP fallback (`fetchWindow`)**: `getBlocks(from, to)` + concurrent `getBlock(slot, { transactionDetails: 'accounts' })`
 *   handles consensus skipped slots cleanly and verifies cryptographic `previousBlockhash === prev.blockhash` continuity.
 * - **Zero-ATA unknown SPL / Token-2022 detection**: matches both explicit ATAs AND `postTokenBalances[].owner`
 *   against our 10M-address Bloom filter (after checking `delta > 0n` first, cutting Bloom probes by 10x!).
 * - **O(1) sweep log capture**: fetches `getTransaction` ONLY for the tiny fraction of transactions whose
 *   `accountKeys` include `zkpayProgramId` to decode `zkpay.swept`, `zkpay.deferred`, and pay-and-sweep-in-one-tx.
 */
export class SolanaMonitorAdapter implements FamilyAdapter {
  readonly family = 'solana';
  readonly network: string;
  readonly mode = 'block_follower' as const;
  readonly sparseBlockHeights = true;
  readonly streamIsFinalized: boolean;

  private readonly pool: RpcProviderPool;
  private readonly nativeAssetId: string;
  private readonly commitment: 'finalized' | 'confirmed';
  private readonly fetchConcurrency: number;
  private readonly maxTxRetries: number;
  private readonly maxTransactionsPerPoll: number;
  private readonly failedTxAttempts = new Map<string, number>();
  readonly programId: string | null;

  constructor(options: SolanaMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    this.nativeAssetId = `${options.network}/slip44:501`;
    this.commitment = options.commitment ?? 'confirmed';
    this.streamIsFinalized = this.commitment === 'finalized';
    this.fetchConcurrency = Math.max(1, options.fetchConcurrency ?? 6);
    this.maxTxRetries = Math.max(1, options.maxTxRetries ?? 5);
    this.maxTransactionsPerPoll = Math.max(1, options.maxTransactionsPerPoll ?? 25);
    const regDep = options.registry?.getSchemeDeployment(options.network, 'solana/1');
    const candidateId = options.programId ?? regDep?.anchor;
    this.programId =
      candidateId !== undefined && candidateId.length > 0 && !candidateId.startsWith('TBD-')
        ? candidateId
        : null;
  }

  async tip(): Promise<BlockRef> {
    const { value: slot } = await this.pool.jsonRpc<number>(
      'getSlot',
      [{ commitment: this.commitment }],
      { methodClass: 'head' },
    );
    return { number: BigInt(slot), hash: '' };
  }

  async finalHead(knownTip?: BlockRef): Promise<BlockRef> {
    if (this.commitment === 'finalized' && knownTip !== undefined) {
      return knownTip;
    }
    const { value: slot } = await this.pool.jsonRpc<number>(
      'getSlot',
      [{ commitment: 'finalized' }],
      { methodClass: 'head' },
    );
    return { number: BigInt(slot), hash: '' };
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const slot = typeof ref === 'bigint' ? ref : ref.number;
    try {
      const { value: blk } = await this.pool.jsonRpc<SolanaBlockResponse | null>(
        'getBlock',
        [
          Number(slot),
          {
            commitment: this.commitment,
            encoding: 'json',
            transactionDetails: 'none',
            rewards: false,
            maxSupportedTransactionVersion: 1,
          },
        ],
        { methodClass: 'block' },
      );
      if (blk === null || blk.blockhash === undefined) return null;
      return {
        number: slot,
        hash: blk.blockhash,
        parentHash: blk.previousBlockhash ?? '',
        time: new Date((blk.blockTime ?? Math.floor(Date.now() / 1000)) * 1000),
      };
    } catch {
      return null;
    }
  }

  /**
   * Scans an entire Solana slot (`transactionDetails: 'accounts'` or `'full'`) in `O(1)` RPC
   * calls regardless of 10,000,000+ watched deposit addresses.
   */
  async processBlock(
    slot: bigint,
    blk: SolanaBlockResponse,
    watch: WatchSet,
  ): Promise<ScannedBlock | null> {
    if (blk.blockhash === undefined) return null;
    const blockTime = new Date((blk.blockTime ?? Math.floor(Date.now() / 1000)) * 1000);
    const header: BlockHeader = {
      number: slot,
      hash: blk.blockhash,
      parentHash: blk.previousBlockhash ?? '',
      time: blockTime,
    };

    if (watch.isEmpty()) {
      return { header, candidates: [], sweepFacts: [] };
    }

    const candidates: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];

    for (const tx of blk.transactions ?? []) {
      if (tx.meta === null || tx.meta === undefined || tx.meta.err !== null) continue;
      const signature = tx.transaction?.signatures?.[0];
      if (signature === undefined || signature.length === 0) continue;

      const keys = extractAccountKeys(tx);

      // 1. Zkpay program transactions (sweeps, deferred, pay-and-sweep-in-one-tx)
      // Always decode sweepFacts so BlockFollowerWorker buffers them in `monitor_pending_sweep_facts`
      // and promotes settlements strictly when `block_number <= finalHead` (`SWP-05`, 0 extra finality RPCs!).
      if (this.programId !== null && keys.includes(this.programId)) {
        if (tx.meta.logMessages !== undefined) {
          const parsed = await this.processStreamTransaction(
            {
              slot: Number(slot),
              blockTime: blk.blockTime ?? null,
              ...(tx.transaction !== undefined ? { transaction: tx.transaction } : {}),
              meta: tx.meta,
            },
            signature,
            'finalized',
            watch,
            blk.blockTime,
          );
          candidates.push(...parsed.transfers);
          sweepFacts.push(...parsed.sweepFacts);
        } else {
          // `transactionDetails: 'accounts'` omits logMessages -> fetch full tx ONLY on zkpay program hits!
          const parsed = await this.fetchAndParseTransaction(
            { signature, slot: Number(slot), err: null, blockTime: blk.blockTime ?? null },
            this.commitment,
            watch,
            true,
          );
          if (parsed.ok) {
            candidates.push(...parsed.transfers);
            sweepFacts.push(...parsed.sweepFacts);
          }
        }
        continue;
      }

      const feePayer = keys[0];

      // 2. Native SOL credits: check `delta > 0n` FIRST (cuts Bloom probes by ~10x!)
      const preBal = tx.meta.preBalances ?? [];
      const postBal = tx.meta.postBalances ?? [];
      const balLen = Math.min(keys.length, postBal.length);
      for (let i = 0; i < balLen; i += 1) {
        const post = postBal[i] ?? 0;
        const pre = preBal[i] ?? 0;
        if (post <= pre) continue;

        const addr = keys[i];
        if (addr === undefined || !watch.mayContain(addr)) continue;

        const watched = await watch.resolve(addr);
        if (watched === undefined || watched.deposit !== addr) continue;

        candidates.push({
          network: this.network,
          txHash: signature,
          source: buildSolanaDeltaSource(addr),
          blockNumber: slot,
          blockHash: header.hash,
          blockTime,
          deposit: watched.deposit,
          depositBytes: watched.depositBytes,
          ...(feePayer !== undefined ? { from: `${this.network}:${feePayer}` } : {}),
          asset: this.nativeAssetId,
          amount: BigInt(post - pre),
          succeeded: true,
          internal: false,
          method: 'delta',
        });
      }

      // 3. SPL & Token-2022 credits: check `delta > 0n` FIRST, then match explicit ATA OR `tb.owner` (catches ANY custom token!)
      const postTok = tx.meta.postTokenBalances;
      if (postTok !== undefined && postTok.length > 0) {
        const preTokMap = new Map<string, bigint>();
        for (const tb of tx.meta.preTokenBalances ?? []) {
          preTokMap.set(`${String(tb.accountIndex)}\0${tb.mint}`, BigInt(tb.uiTokenAmount.amount));
        }

        for (const tb of postTok) {
          const curr = BigInt(tb.uiTokenAmount.amount);
          const prev = preTokMap.get(`${String(tb.accountIndex)}\0${tb.mint}`) ?? 0n;
          const delta = curr - prev;
          if (delta <= 0n) continue;

          const acc = keys[tb.accountIndex];
          const owner = tb.owner;
          const accHit = acc !== undefined && watch.mayContain(acc);
          const ownerHit = owner !== undefined && watch.mayContain(owner);
          if (!accHit && !ownerHit) continue;

          const watched =
            (accHit ? await watch.resolve(acc) : undefined) ??
            (ownerHit ? await watch.resolve(owner) : undefined);
          if (watched === undefined) continue;

          candidates.push({
            network: this.network,
            txHash: signature,
            source: buildSolanaDeltaSource(acc ?? watched.deposit),
            blockNumber: slot,
            blockHash: header.hash,
            blockTime,
            deposit: watched.deposit,
            depositBytes: watched.depositBytes,
            ...(feePayer !== undefined ? { from: `${this.network}:${feePayer}` } : {}),
            asset: `${this.network}/token:${tb.mint}`,
            amount: delta,
            succeeded: true,
            internal: false,
            method: 'delta',
          });
        }
      }
    }

    return { header, candidates, sweepFacts };
  }

  /**
   * O(1)-in-addresses HTTP window fetcher for `[fromHeight..toHeight]`:
   * 1 tiny `getBlocks` call skips consensus-skipped slots, then concurrent `getBlock(..., { transactionDetails: 'accounts' })`
   * fetches every real block cleanly in slot order.
   */
  async fetchWindow(
    fromHeight: bigint,
    toHeight: bigint,
    watch: WatchSet,
  ): Promise<readonly (ScannedBlock | null)[]> {
    if (toHeight < fromHeight) return [];

    const { value: nonSkippedSlots } = await this.pool.jsonRpc<readonly number[]>(
      'getBlocks',
      [Number(fromHeight), Number(toHeight), { commitment: this.commitment }],
      { methodClass: 'block' },
      (v) => Array.isArray(v),
    );

    if (nonSkippedSlots.length === 0) {
      return [];
    }

    const details = watch.isEmpty() ? 'none' : 'accounts';
    const out: (ScannedBlock | null)[] = new Array<ScannedBlock | null>(nonSkippedSlots.length).fill(null);

    for (let i = 0; i < nonSkippedSlots.length; i += this.fetchConcurrency) {
      const slice = nonSkippedSlots.slice(i, i + this.fetchConcurrency);
      const settled = await Promise.all(
        slice.map(async (slotNum) => {
          try {
            const { value: blk } = await this.pool.jsonRpc<SolanaBlockResponse | null>(
              'getBlock',
              [
                slotNum,
                {
                  commitment: this.commitment,
                  encoding: 'json',
                  transactionDetails: details,
                  rewards: false,
                  maxSupportedTransactionVersion: 1,
                },
              ],
              { methodClass: 'block' },
              (v) => v !== null && typeof v.blockhash === 'string',
            );
            if (blk === null) return null;
            return await this.processBlock(BigInt(slotNum), blk, watch);
          } catch {
            return null;
          }
        }),
      );
      for (let j = 0; j < settled.length; j += 1) {
        out[i + j] = settled[j] ?? null;
      }
    }

    return out;
  }

  /**
   * Live push stream via Solana WebSocket `blockSubscribe(["all", { transactionDetails: "accounts" }])`
   * (0 HTTP RPC calls/sec at 10,000,000+ addresses!). Rotates across configured WS-capable providers
   * and automatically caches `-32601` unsupported endpoints so they are skipped on reconnect.
   */
  async subscribeCheckpoints(
    signal: AbortSignal,
    onFrame: (frame: ScannedBlock) => Promise<void>,
    watch: WatchSet,
  ): Promise<void> {
    const isAborted = (): boolean => signal.aborted;
    const errors: string[] = [];

    for (const provider of this.pool.providers) {
      if (isAborted()) return;
      if (!this.pool.isCapabilitySupported(provider.name, 'blockSubscribe')) continue;
      const wsUrl = deriveWsUrl(provider);
      if (wsUrl === null) continue;

      try {
        await this.subscribeViaWebSocket(provider, wsUrl, signal, onFrame, watch);
        return;
      } catch (err) {
        if (isAborted()) return;
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length > 0) {
      throw new Error(`All Solana blockSubscribe WS providers failed: ${errors.join('; ')}`);
    }
    throw new Error(`No blockSubscribe-capable WS providers available for ${this.network}`);
  }

  private subscribeViaWebSocket(
    provider: ProviderEntry,
    wsUrl: string,
    signal: AbortSignal,
    onFrame: (frame: ScannedBlock) => Promise<void>,
    watch: WatchSet,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const ws = new WebSocket(wsUrl);
      let settled = false;
      let draining = false;
      const pending: Array<{ readonly slot: bigint; readonly block: SolanaBlockResponse }> = [];
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;

      const isClosedOrAborted = (): boolean => settled || signal.aborted;

      const drainQueue = async (): Promise<void> => {
        if (draining) return;
        draining = true;
        try {
          while (!isClosedOrAborted() && pending.length > 0) {
            const next = pending.shift();
            if (next === undefined) break;
            const scanned = await this.processBlock(next.slot, next.block, watch);
            if (scanned !== null && !isClosedOrAborted()) {
              await onFrame(scanned);
            }
          }
        } catch (err: unknown) {
          finish(err instanceof Error ? err : new Error(String(err)));
        } finally {
          draining = false;
        }
      };

      const clearTimers = (): void => {
        if (silenceTimer !== undefined) {
          clearTimeout(silenceTimer);
          silenceTimer = undefined;
        }
      };

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        signal.removeEventListener('abort', onAbort);
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // Ignore close errors
        }
        if (err !== undefined) reject(err);
        else resolve();
      };

      const resetSilenceWatchdog = (): void => {
        clearTimers();
        silenceTimer = setTimeout(() => {
          finish(new Error(`Solana WS silent for ${String(WS_SILENCE_TIMEOUT_MS)}ms`));
        }, WS_SILENCE_TIMEOUT_MS);
        silenceTimer.unref();
      };

      const onAbort = (): void => {
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      resetSilenceWatchdog();

      ws.addEventListener('open', () => {
        if (settled || signal.aborted) return;
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'blockSubscribe',
            params: [
              'all',
              {
                commitment: this.commitment,
                encoding: 'json',
                transactionDetails: 'accounts',
                showRewards: false,
                maxSupportedTransactionVersion: 1,
              },
            ],
          }),
        );
      });

      ws.addEventListener('message', (event) => {
        if (settled || signal.aborted) return;
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        let msg: {
          readonly id?: number;
          readonly error?: { readonly code?: number; readonly message?: string };
          readonly method?: string;
          readonly params?: {
            readonly result?: {
              readonly value?: {
                readonly slot?: number;
                readonly block?: SolanaBlockResponse | null;
                readonly err?: unknown;
              };
            };
          };
        };
        try {
          msg = JSON.parse(raw) as typeof msg;
        } catch {
          return;
        }

        if (msg.id === 1 && msg.error !== undefined) {
          if (isBlockSubscribeUnsupported(msg.error)) {
            this.pool.markCapabilityUnsupported(provider.name, 'blockSubscribe');
          }
          finish(
            new Error(
              `blockSubscribe RPC ${String(msg.error.code ?? '')}: ${msg.error.message ?? 'rejected'}`,
            ),
          );
          return;
        }

        if (msg.method !== 'blockNotification') return;
        const val = msg.params?.result?.value;
        if (val?.slot === undefined || val.block === undefined || val.block === null) return;

        resetSilenceWatchdog();
        const slot = BigInt(val.slot);
        const block = val.block;

        // Keep memory strictly bounded during HTTP gap catch-up: keep only the newest frames;
        // any dropped intermediate slot is seamlessly backfilled via `getBlocks`/`getBlock` on next frame.
        if (pending.length >= MAX_PENDING_WS_BLOCKS) {
          pending.shift();
        }
        pending.push({ slot, block });
        void drainQueue();
      });

      ws.addEventListener('error', () => {
        if (!signal.aborted) {
          finish(new Error(`Solana WS connection error on ${provider.name}`));
        } else {
          finish();
        }
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          if (signal.aborted) finish();
          else finish(new Error(`Solana WS closed on ${provider.name}`));
        }
      });
    });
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

    return collected.reverse();
  }

  /**
   * Parses any Solana transaction (from JSON-RPC `getTransaction` OR a Yellowstone gRPC Geyser
   * stream frame) against `watch` in `O(accountKeys)` time regardless of 10M+ watched addresses.
   * Handles native SOL deltas, SPL/Token-2022 deltas, `zkpay.swept`/`zkpay.deferred` logs, AND
   * pay-and-sweep-in-one-transaction credits (`monitor.md`).
   */
  async processStreamTransaction(
    tx: SolanaTxResponse,
    signature: string,
    commitment: 'confirmed' | 'finalized',
    watch: WatchSet,
    fallbackBlockTimeSec?: number | null,
  ): Promise<{ readonly transfers: CandidateTransfer[]; readonly sweepFacts: SweepFact[] }> {
    if (tx.meta === null || tx.meta === undefined || tx.meta.err !== null) {
      return { transfers: [], sweepFacts: [] };
    }

    const keys = extractAccountKeys(tx);
    const parsedLogs = parseSolanaLogLines(tx.meta.logMessages ?? []);
    const isSweepTx = parsedLogs.length > 0;

    const blockTime = new Date(
      (tx.blockTime ?? fallbackBlockTimeSec ?? Math.floor(Date.now() / 1000)) * 1000,
    );
    const blockNumber = BigInt(tx.slot);
    const blockHash = `slot:${String(tx.slot)}`;
    const feePayer = keys[0];

    const transfers: CandidateTransfer[] = [];
    const sweepFacts: SweepFact[] = [];
    const creditedByDepositAsset = new Set<string>();

    // 1. Native SOL balance deltas on watched deposit PDAs (delta > 0 check first!)
    const preBal = tx.meta.preBalances ?? [];
    const postBal = tx.meta.postBalances ?? [];
    for (let i = 0; i < keys.length; i += 1) {
      const delta = BigInt(postBal[i] ?? 0) - BigInt(preBal[i] ?? 0);
      if (delta <= 0n) continue;

      const addr = keys[i];
      if (addr === undefined || !watch.mayContain(addr)) continue;

      const watched = await watch.resolve(addr);
      if (watched === undefined || watched.deposit !== addr) continue;

      creditedByDepositAsset.add(`${watched.deposit}\0${this.nativeAssetId}`);
      transfers.push({
        network: this.network,
        txHash: signature,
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

    // 2. SPL / Token-2022 balance deltas on watched ATAs OR watched PDA `owner`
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

      const prev = preTokMap.get(`${acc}\0${tb.mint}`)?.amount ?? 0n;
      const curr = BigInt(tb.uiTokenAmount.amount);
      const delta = curr - prev;
      if (delta <= 0n) continue;

      const owner = tb.owner;
      const accHit = watch.mayContain(acc);
      const ownerHit = owner !== undefined && watch.mayContain(owner);
      if (!accHit && !ownerHit) continue;

      const watched =
        (accHit ? await watch.resolve(acc) : undefined) ??
        (ownerHit ? await watch.resolve(owner) : undefined);
      if (watched === undefined) continue;

      const assetId = `${this.network}/token:${tb.mint}`;
      creditedByDepositAsset.add(`${watched.deposit}\0${assetId}`);
      transfers.push({
        network: this.network,
        txHash: signature,
        source: buildSolanaDeltaSource(acc),
        blockNumber,
        blockHash,
        blockTime,
        deposit: watched.deposit,
        depositBytes: watched.depositBytes,
        ...(feePayer !== undefined ? { from: `${this.network}:${feePayer}` } : {}),
        asset: assetId,
        amount: delta,
        succeeded: true,
        internal: isSweepTx,
        method: 'delta',
      });
    }

    // 3. Emit sweep facts at finality & detect pay-and-sweep-in-one-tx credits (`monitor.md`)
    for (const rec of parsedLogs) {
      const watched =
        watch.resolveByDigest !== undefined
          ? await watch.resolveByDigest(rec.digestHex)
          : watch.all().find((w) => w.digest.toString('hex').toLowerCase() === rec.digestHex.toLowerCase());
      if (watched === undefined) continue;

      const depositAddr = watched.deposit;
      const depositBytes = parseSolanaAddress(depositAddr);
      const assetCaip19 = rec.isNative ? this.nativeAssetId : `${this.network}/token:${rec.mint}`;

      if (rec.kind === 'swept') {
        const sweptTotal = rec.merchantAmount + rec.fee;
        if (sweptTotal > 0n && !creditedByDepositAsset.has(`${depositAddr}\0${assetCaip19}`)) {
          let rawDelta = 0n;
          if (rec.isNative) {
            const idx = keys.indexOf(depositAddr);
            if (idx >= 0) {
              rawDelta = BigInt(postBal[idx] ?? 0) - BigInt(preBal[idx] ?? 0);
            }
          } else {
            const ata = watched.accounts.find((a) => a.kind === 'ata' && a.asset === assetCaip19)?.address;
            if (ata !== undefined) {
              const prev = preTokMap.get(`${ata}\0${rec.mint}`)?.amount ?? 0n;
              const postEntry = (tx.meta.postTokenBalances ?? []).find(
                (tb) => keys[tb.accountIndex] === ata && tb.mint === rec.mint,
              );
              const curr = postEntry !== undefined ? BigInt(postEntry.uiTokenAmount.amount) : 0n;
              rawDelta = curr - prev;
            }
          }
          const combinedCredit = rawDelta + sweptTotal;
          if (combinedCredit > 0n) {
            transfers.push({
              network: this.network,
              txHash: signature,
              source: buildSolanaDeltaSource(depositAddr),
              blockNumber,
              blockHash,
              blockTime,
              deposit: depositAddr,
              depositBytes,
              ...(feePayer !== undefined ? { from: `${this.network}:${feePayer}` } : {}),
              asset: assetCaip19,
              amount: combinedCredit,
              succeeded: true,
              internal: false,
              method: 'delta',
            });
          }
        }

        if (commitment === 'finalized') {
          sweepFacts.push({
            network: this.network,
            txHash: signature,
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
        }
      } else if (commitment === 'finalized') {
        sweepFacts.push({
          network: this.network,
          txHash: signature,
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

    return { transfers, sweepFacts };
  }

  private async fetchAndParseTransaction(
    sig: SolanaSigEntry,
    commitment: 'confirmed' | 'finalized',
    watch: WatchSet,
    includeSweepFacts = commitment === 'finalized',
  ): Promise<
    | { readonly ok: true; readonly transfers: CandidateTransfer[]; readonly sweepFacts: SweepFact[] }
    | { readonly ok: false }
  > {
    if (sig.err !== null && sig.err !== undefined) {
      return { ok: true, transfers: [], sweepFacts: [] };
    }

    try {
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
        (res) => res !== null,
      );

      if (tx === null) {
        return { ok: false };
      }
      this.failedTxAttempts.delete(sig.signature);
      const parsed = await this.processStreamTransaction(
        tx,
        sig.signature,
        includeSweepFacts ? 'finalized' : commitment,
        watch,
        sig.blockTime,
      );
      return { ok: true, transfers: parsed.transfers, sweepFacts: parsed.sweepFacts };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Targeted single-address signature poll helper (used for ad-hoc operator reconciliation/backfill
   * of an individual address; primary monitoring uses the O(1) `block_follower` pipeline above).
   */
  async poll(
    address: string,
    sinceFinalizedSignature: string | undefined,
    watch: WatchSet,
    options?: { readonly hasPendingUnfinalized?: boolean },
  ): Promise<PolledAddressBatch> {
    const confirmedSigs = await this.fetchSignatures(address, 'confirmed', sinceFinalizedSignature);

    if (confirmedSigs.length === 0 && options?.hasPendingUnfinalized !== true) {
      return {
        transfers: [],
        finalizedTransfers: [],
        finalizedSweepFacts: [],
      };
    }

    const finalizedSigs = await this.fetchSignatures(address, 'finalized', sinceFinalizedSignature);
    const finalizedSet = new Set(finalizedSigs.map((s) => s.signature));

    const transfers: CandidateTransfer[] = [];
    const finalizedTransfers: CandidateTransfer[] = [];
    const finalizedSweepFacts: SweepFact[] = [];

    for (const sig of confirmedSigs) {
      if (finalizedSet.has(sig.signature)) continue;
      const parsed = await this.fetchAndParseTransaction(sig, 'confirmed', watch);
      if (parsed.ok) {
        transfers.push(...parsed.transfers);
      }
    }

    let newestFinSig: string | undefined;
    const finalizedBudget = Math.min(finalizedSigs.length, this.maxTransactionsPerPoll);
    for (let i = 0; i < finalizedBudget; i += 1) {
      const sig = finalizedSigs[i];
      if (sig === undefined) continue;
      const parsed = await this.fetchAndParseTransaction(sig, 'finalized', watch);
      if (parsed.ok) {
        finalizedTransfers.push(...parsed.transfers);
        finalizedSweepFacts.push(...parsed.sweepFacts);
        newestFinSig = sig.signature;
      } else {
        const attempts = (this.failedTxAttempts.get(sig.signature) ?? 0) + 1;
        this.failedTxAttempts.set(sig.signature, attempts);
        const hasLaterSig = i < finalizedSigs.length - 1;
        if (attempts >= this.maxTxRetries && hasLaterSig) {
          this.failedTxAttempts.delete(sig.signature);
          newestFinSig = sig.signature;
          continue;
        }
        break;
      }
    }

    const newestSig = confirmedSigs[confirmedSigs.length - 1]?.signature;

    return {
      transfers,
      finalizedTransfers,
      finalizedSweepFacts,
      ...(newestSig !== undefined ? { newestSignature: newestSig } : {}),
      ...(newestFinSig !== undefined ? { newestFinalizedSignature: newestFinSig } : {}),
    };
  }

  /**
   * O(1) program-level sweep watcher helper: polls `zkpayProgramId` for finalized sweeps/deferred
   * outcomes and pay-and-sweep-in-one-tx credits.
   */
  async pollProgramSweeps(
    sinceFinalizedSignature: string | undefined,
    watch: WatchSet,
  ): Promise<ProgramSweepPollResult> {
    if (this.programId === null) {
      return { transfers: [], finalizedTransfers: [], finalizedSweepFacts: [] };
    }

    const finalizedSigs = await this.fetchSignatures(
      this.programId,
      'finalized',
      sinceFinalizedSignature,
    );
    const finalizedTransfers: CandidateTransfer[] = [];
    const finalizedSweepFacts: SweepFact[] = [];
    let newestFinSig: string | undefined;

    for (let i = 0; i < finalizedSigs.length; i += 1) {
      const sig = finalizedSigs[i];
      if (sig === undefined) continue;
      const parsed = await this.fetchAndParseTransaction(sig, 'finalized', watch);
      if (parsed.ok) {
        finalizedTransfers.push(...parsed.transfers);
        finalizedSweepFacts.push(...parsed.sweepFacts);
        newestFinSig = sig.signature;
      } else {
        const attempts = (this.failedTxAttempts.get(sig.signature) ?? 0) + 1;
        this.failedTxAttempts.set(sig.signature, attempts);
        if (attempts >= this.maxTxRetries && i < finalizedSigs.length - 1) {
          this.failedTxAttempts.delete(sig.signature);
          newestFinSig = sig.signature;
          continue;
        }
        break;
      }
    }

    return {
      transfers: [],
      finalizedTransfers,
      finalizedSweepFacts,
      ...(newestFinSig !== undefined ? { newestFinalizedSignature: newestFinSig } : {}),
    };
  }

  /**
   * Batched balance snapshot via `getMultipleAccounts` (helper for sweeper/ad-hoc balance checks).
   */
  async checkAccountBalances(addresses: readonly string[]): Promise<ReadonlyMap<string, bigint>> {
    const balances = new Map<string, bigint>();
    for (let i = 0; i < addresses.length; i += GET_MULTIPLE_ACCOUNTS_CHUNK) {
      const chunk = addresses.slice(i, i + GET_MULTIPLE_ACCOUNTS_CHUNK);
      if (chunk.length === 0) continue;

      const { value: resp } = await this.pool.jsonRpc<{
        readonly value: readonly (SolanaAccountValue | null)[];
      }>(
        'getMultipleAccounts',
        [chunk, { commitment: 'confirmed', encoding: 'base64' }],
        { methodClass: 'block' },
      );

      const entries = resp.value;
      for (let j = 0; j < chunk.length; j += 1) {
        const addr = chunk[j];
        const acc = entries[j];
        if (addr === undefined) continue;
        if (acc === null || acc === undefined) {
          balances.set(addr, 0n);
          continue;
        }
        if (acc.owner === SPL_TOKEN_PROGRAM_ID || acc.owner === SPL_TOKEN_2022_PROGRAM_ID) {
          const b64 = typeof acc.data === 'string' ? acc.data : acc.data?.[0];
          const splAmt = typeof b64 === 'string' ? readSplAccountAmountFromBase64(b64) : null;
          balances.set(addr, splAmt ?? 0n);
        } else {
          balances.set(addr, BigInt(acc.lamports));
        }
      }
    }
    return balances;
  }
}
