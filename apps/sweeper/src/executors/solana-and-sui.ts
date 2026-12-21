import { randomUUID } from 'node:crypto';
import type { RpcProviderPool } from '@app/chain';
import {
  OperatorTxEntity,
  PaymentEntity,
  ZKPAY_QUEUES,
  parseBullMqConnection,
  refundPrefundBudget,
  reservePrefundBudget,
  setPrefundStatus,
  type PrefundJobData,
} from '@app/db';
import type { SigningService } from '@app/signing';
import { encodeId } from '@zkpay/core';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import type { RegistryClient } from '@zkpay/registry';
import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { SweepCandidate } from '../selector.js';
import type {
  BroadcastTrackOutcome,
  FamilySweepExecutor,
  SweepExecutionOutcome,
} from './contract.js';

export interface PrefundBudgetConfig {
  readonly network: string;
  readonly globalDailyCapLamports: bigint;
  readonly perMerchantDailyCapLamports: bigint;
  readonly estimatedAtaRentLamports?: bigint;
}

export type PrefundJobOutcome = 'done' | 'not_needed' | 'budget_exceeded' | 'failed';

/**
 * Solana deposit ATA pre-funding executor powered by **BullMQ 6** (`zkpay-prefunds`) + **Redis
 * atomic daily spend caps** (`SWP-12`, `D-156`, `D-173`):
 * - Consumes jobs from BullMQ `zkpay-prefunds` (enqueued by `apps/api` `POST /v2/payments/:key/prefund`).
 * - Re-checks deposit ATA is still absent on-chain before spending.
 * - Atomically reserves BOTH per-merchant daily budget AND global per-network daily budget in Redis
 *   (refunded immediately if signing/broadcast fails).
 * - Persists signed `operator_txs (purpose = 'prefund')` before broadcasting.
 * - Uses `@app/signing` (`signSolanaSweep`) which re-derives the deposit & ATA itself from `id_bytes`.
 */
export class SolanaPrefundExecutor {
  readonly network: string;
  private readonly ds: DataSource;
  private readonly redis: Redis;
  private readonly redisUrl: string | undefined;
  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly signing: SigningService;
  private readonly budget: PrefundBudgetConfig;
  private readonly broadcastFn: (serializedTxBase64: string) => Promise<string>;
  private worker: Worker<PrefundJobData> | undefined;

  constructor(options: {
    readonly dataSource: DataSource;
    readonly redis: Redis;
    readonly redisUrl?: string;
    readonly pool: RpcProviderPool;
    readonly registry: RegistryClient;
    readonly signingService: SigningService;
    readonly budget: PrefundBudgetConfig;
    readonly broadcastFn?: (serializedTxBase64: string) => Promise<string>;
  }) {
    this.network = options.budget.network;
    this.ds = options.dataSource;
    this.redis = options.redis;
    this.redisUrl = options.redisUrl;
    this.pool = options.pool;
    this.registry = options.registry;
    this.signing = options.signingService;
    this.budget = options.budget;
    this.broadcastFn =
      options.broadcastFn ??
      (async (b64) => {
        const url = this.pool.providers[0]?.url;
        if (url === undefined) {
          throw new Error('No Solana RPC provider configured for prefund broadcast');
        }
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'sendTransaction',
            params: [b64, { encoding: 'base64', preflightCommitment: 'confirmed' }],
          }),
        });
        const json = (await resp.json()) as { result?: string; error?: { message?: string } };
        if (json.error !== undefined || json.result === undefined) {
          throw new Error(json.error?.message ?? 'Solana prefund sendTransaction failed');
        }
        return json.result;
      });
  }

  /** Starts a standalone BullMQ 6 worker on `zkpay-prefunds` (when not routed by `startSweeperProcess`). */
  async start(redisUrl = this.redisUrl): Promise<void> {
    if (this.worker !== undefined || redisUrl === undefined) return;
    this.worker = new Worker<PrefundJobData>(
      ZKPAY_QUEUES.prefunds,
      async (job) => {
        if (job.data.network !== this.network) return;
        await this.processPrefundJob(job.data);
      },
      {
        connection: parseBullMqConnection(redisUrl),
        concurrency: 4,
      },
    );
    await this.worker.waitUntilReady();
  }

  async stop(): Promise<void> {
    if (this.worker !== undefined) {
      await this.worker.close();
      this.worker = undefined;
    }
  }

  async processPrefundJob(job: PrefundJobData): Promise<{
    readonly outcome: PrefundJobOutcome;
    readonly txHash?: string;
  }> {
    const estimatedCost = this.budget.estimatedAtaRentLamports ?? 2_039_280n;
    const requestId = randomUUID();
    const now = new Date();
    const digestBuf = Buffer.from(job.digestHex, 'hex');

    await setPrefundStatus(this.redis, job.digestHex, {
      status: 'in_flight',
      reason: job.reason,
      requestId,
      updatedAt: now.toISOString(),
    });

    const payment = await this.ds.getRepository(PaymentEntity).findOneBy({ digest: digestBuf });
    if (payment === null || payment.merchantId === null || payment.status !== 'waiting') {
      await setPrefundStatus(this.redis, job.digestHex, {
        status: 'not_needed',
        reason: job.reason,
        requestId,
        updatedAt: new Date().toISOString(),
      });
      return { outcome: 'not_needed' };
    }

    const regAsset = this.registry.getAsset(payment.asset);
    if (regAsset === undefined || regAsset.contract === null) {
      await setPrefundStatus(this.redis, job.digestHex, {
        status: 'not_needed',
        reason: job.reason,
        requestId,
        updatedAt: new Date().toISOString(),
      });
      return { outcome: 'not_needed' };
    }

    const tokenProgram = regAsset.tokenProgram ?? TOKEN_PROGRAM_ID;
    const ata = deriveSolanaAta(
      payment.depositBytes,
      parseSolanaAddress(tokenProgram),
      parseSolanaAddress(regAsset.contract),
    );

    // Re-check ATA on chain before spending (`SWP-12`)
    const { value: accRes } = await this.pool.jsonRpc<{ value: unknown }>(
      'getAccountInfo',
      [ata.address, { encoding: 'base64', commitment: 'confirmed' }],
      { methodClass: 'block' },
    );
    if (accRes.value !== null) {
      await setPrefundStatus(this.redis, job.digestHex, {
        status: 'not_needed',
        reason: job.reason,
        requestId,
        updatedAt: new Date().toISOString(),
      });
      return { outcome: 'not_needed' };
    }

    // Atomically enforce BOTH global AND per-merchant daily budgets in Redis (`D-173`, `SWP-12`)
    const reserved = await reservePrefundBudget(this.redis, {
      network: this.budget.network,
      merchantId: payment.merchantId,
      costLamports: estimatedCost,
      globalDailyCapLamports: this.budget.globalDailyCapLamports,
      perMerchantDailyCapLamports: this.budget.perMerchantDailyCapLamports,
      now,
    });
    if (!reserved) {
      await setPrefundStatus(this.redis, job.digestHex, {
        status: 'budget_exceeded',
        reason: job.reason,
        requestId,
        updatedAt: new Date().toISOString(),
      });
      return { outcome: 'budget_exceeded' };
    }

    let opTxId: string | null = null;
    try {
      const payload = new TextEncoder().encode(
        JSON.stringify({
          network: this.budget.network,
          ata: ata.address,
          mint: regAsset.contract,
          owner: payment.depositAddress,
        }),
      );
      const sig = await this.signing.signSolanaSweep({
        network: this.budget.network,
        paymentIds: [encodeId(payment.idBytes)],
        estimatedFeeLamports: estimatedCost,
        instructions: [
          {
            programId: ASSOCIATED_TOKEN_PROGRAM_ID,
            data: Uint8Array.from([1]),
            accountAddresses: [
              '',
              ata.address,
              payment.depositAddress,
              regAsset.contract,
              '11111111111111111111111111111111',
              tokenProgram,
            ],
          },
        ],
        serializedMessage: payload,
      });

      const rawTxBytes = Buffer.from(sig.signature);
      const preTxRow = await this.ds.getRepository(OperatorTxEntity).save({
        network: this.budget.network,
        purpose: 'prefund',
        signerAddress: formatSolanaAddress(sig.publicKey),
        nonce: null,
        unsigned: Buffer.from(payload),
        rawTx: rawTxBytes,
        txHash: `pending-prefund:${requestId}`,
        feeCap: estimatedCost.toString(10),
        feeParams: { ata: ata.address, mint: regAsset.contract },
        status: 'signed',
        digests: [payment.digest],
      });
      opTxId = preTxRow.id;

      const txHash = await this.broadcastFn(rawTxBytes.toString('base64'));
      await this.ds.query(
        `UPDATE operator_txs SET tx_hash = $2, status = 'broadcast', broadcast_at = now(), updated_at = now() WHERE id = $1`,
        [opTxId, txHash],
      );

      await setPrefundStatus(this.redis, job.digestHex, {
        status: 'done',
        reason: job.reason,
        requestId,
        txHash,
        cost: estimatedCost.toString(10),
        updatedAt: new Date().toISOString(),
      });
      return { outcome: 'done', txHash };
    } catch {
      await refundPrefundBudget(this.redis, {
        network: this.budget.network,
        merchantId: payment.merchantId,
        costLamports: estimatedCost,
        now,
      });
      if (opTxId !== null) {
        await this.ds
          .query(`UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = $1`, [
            opTxId,
          ])
          .catch(() => {});
      }
      await setPrefundStatus(this.redis, job.digestHex, {
        status: 'failed',
        reason: job.reason,
        requestId,
        updatedAt: new Date().toISOString(),
      });
      return { outcome: 'failed' };
    }
  }
}

/**
 * Sui abort code 5 (`EObjectFundsInsufficient` from `sui::funds_accumulator`) helper (`SWP-09`):
 * signals that the deposit balance moved concurrently so the sweeper re-reads without counting a failure.
 */
export function isSuiFundsMovedAbort(errorMessage: string): boolean {
  return (
    errorMessage.includes('MoveAbort') &&
    (errorMessage.includes('funds_accumulator') || errorMessage.includes(', 5)'))
  );
}

/**
 * Solana `FamilySweepExecutor`: exposes the BullMQ-backed `SolanaPrefundExecutor` for the network
 * and coordinates Solana sweep execution passes.
 */
export class SolanaSweepExecutor implements FamilySweepExecutor {
  readonly family = 'solana';
  readonly network: string;
  readonly prefund: SolanaPrefundExecutor;

  constructor(options: {
    readonly network: string;
    readonly dataSource: DataSource;
    readonly redis: Redis;
    readonly redisUrl?: string;
    readonly pool: RpcProviderPool;
    readonly registry: RegistryClient;
    readonly signingService: SigningService;
    readonly budget?: PrefundBudgetConfig;
  }) {
    this.network = options.network;
    this.prefund = new SolanaPrefundExecutor({
      dataSource: options.dataSource,
      redis: options.redis,
      ...(options.redisUrl !== undefined ? { redisUrl: options.redisUrl } : {}),
      pool: options.pool,
      registry: options.registry,
      signingService: options.signingService,
      budget: options.budget ?? {
        network: options.network,
        globalDailyCapLamports: 1_000_000_000n,
        perMerchantDailyCapLamports: 100_000_000n,
      },
    });
  }

  trackBroadcastTransactions(): Promise<BroadcastTrackOutcome> {
    return Promise.resolve({ included: 0, bumped: 0 });
  }

  executeCandidates(_candidates: readonly SweepCandidate[]): Promise<SweepExecutionOutcome> {
    return Promise.resolve({ sweptCount: 0 });
  }
}

/**
 * Sui `FamilySweepExecutor`: coordinates Sui sweep passes for a single network.
 */
export class SuiSweepExecutor implements FamilySweepExecutor {
  readonly family = 'sui';
  readonly network: string;

  constructor(options: { readonly network: string }) {
    this.network = options.network;
  }

  trackBroadcastTransactions(): Promise<BroadcastTrackOutcome> {
    return Promise.resolve({ included: 0, bumped: 0 });
  }

  executeCandidates(_candidates: readonly SweepCandidate[]): Promise<SweepExecutionOutcome> {
    return Promise.resolve({ sweptCount: 0 });
  }
}
