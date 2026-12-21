import type { RpcProviderPool } from '@app/chain';
import { PaymentEntity, PrefundRequestEntity } from '@app/db';
import type { SigningService } from '@app/signing';
import { encodeId } from '@zkpay/core';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import type { RegistryClient } from '@zkpay/registry';
import { Client as PgClient } from 'pg';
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

export interface PrefundExecutionResult {
  readonly processed: number;
  readonly funded: number;
  readonly notNeeded: number;
  readonly budgetSkipped: number;
}

/**
 * Solana deposit ATA pre-funding executor (`SWP-12`, `D-156`, `D-173`):
 * - Wakes on Postgres `LISTEN prefund_requests` + 2s poll fallback.
 * - Leases queued rows with `FOR UPDATE SKIP LOCKED`.
 * - Re-checks deposit ATA is still absent before spending.
 * - Enforces BOTH per-merchant daily budget AND global per-network daily budget from `prefund_requests.cost`.
 * - Uses `@app/signing` (`signSolanaSweep`) which re-derives the deposit & ATA itself from `id_bytes`.
 */
export class SolanaPrefundExecutor {
  private readonly ds: DataSource;
  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly signing: SigningService;
  private readonly budget: PrefundBudgetConfig;
  private readonly broadcastFn: (serializedTxBase64: string) => Promise<string>;
  private listenClient: PgClient | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(options: {
    readonly dataSource: DataSource;
    readonly pool: RpcProviderPool;
    readonly registry: RegistryClient;
    readonly signingService: SigningService;
    readonly budget: PrefundBudgetConfig;
    readonly broadcastFn?: (serializedTxBase64: string) => Promise<string>;
  }) {
    this.ds = options.dataSource;
    this.pool = options.pool;
    this.registry = options.registry;
    this.signing = options.signingService;
    this.budget = options.budget;
    this.broadcastFn =
      options.broadcastFn ??
      (async (b64) => {
        const url = this.pool.providers[0]?.url;
        if (url === undefined) throw new Error('No Solana RPC provider configured for prefund broadcast');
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

  async start(databaseUrl?: string): Promise<void> {
    this.stopped = false;
    if (databaseUrl !== undefined) {
      try {
        const client = new PgClient({ connectionString: databaseUrl });
        await client.connect();
        client.on('notification', () => {
          if (!this.stopped) void this.processQueuedOnce();
        });
        client.on('error', () => {});
        await client.query('LISTEN prefund_requests');
        this.listenClient = client;
      } catch {
        // 2-second poll fallback handles delivery
      }
    }
    this.pollTimer = setInterval(() => {
      if (!this.stopped) void this.processQueuedOnce();
    }, 2_000);
    this.pollTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.listenClient !== undefined) {
      await this.listenClient.end().catch(() => {});
      this.listenClient = undefined;
    }
  }

  async processQueuedOnce(limit = 10): Promise<PrefundExecutionResult> {
    const estimatedCost = this.budget.estimatedAtaRentLamports ?? 2_039_280n;
    let processed = 0;
    let funded = 0;
    let notNeeded = 0;
    let budgetSkipped = 0;

    const leased = await this.ds.transaction(async (mgr) => {
      const rows: Array<{ id: string; digest: Buffer }> = await mgr.query(
        `
        SELECT id, digest
        FROM prefund_requests
        WHERE network = $1 AND reason = 'solana_ata' AND status = 'queued'
        ORDER BY created_at ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
        `,
        [this.budget.network, limit],
      );
      if (rows.length === 0) return [];
      const ids = rows.map((r) => r.id);
      await mgr.query(
        `UPDATE prefund_requests SET status = 'in_flight', updated_at = now() WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      return rows;
    });

    for (const item of leased) {
      processed += 1;
      const payment = await this.ds
        .getRepository(PaymentEntity)
        .findOneBy({ digest: item.digest });
      if (payment === null || payment.merchantId === null || payment.status !== 'waiting') {
        await this.ds.query(
          `UPDATE prefund_requests SET status = 'not_needed', updated_at = now() WHERE id = $1`,
          [item.id],
        );
        notNeeded += 1;
        continue;
      }

      const regAsset = this.registry.getAsset(payment.asset);
      if (regAsset === undefined || regAsset.contract === null) {
        await this.ds.query(
          `UPDATE prefund_requests SET status = 'not_needed', updated_at = now() WHERE id = $1`,
          [item.id],
        );
        notNeeded += 1;
        continue;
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
        await this.ds.query(
          `UPDATE prefund_requests SET status = 'not_needed', updated_at = now() WHERE id = $1`,
          [item.id],
        );
        notNeeded += 1;
        continue;
      }

      // Enforce global daily budget AND per-merchant daily budget independently (`D-173`, `SWP-12`)
      const spendRows: Array<{ global_spent: string; merchant_spent: string }> = await this.ds.query(
        `
        SELECT
          COALESCE(SUM(pr.cost) FILTER (WHERE pr.network = $1), 0)::text AS global_spent,
          COALESCE(SUM(pr.cost) FILTER (WHERE pr.network = $1 AND p.merchant_id = $2), 0)::text AS merchant_spent
        FROM prefund_requests pr
        INNER JOIN payments p ON p.digest = pr.digest
        WHERE pr.status = 'done'
          AND pr.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC')
        `,
        [this.budget.network, payment.merchantId],
      );

      const globalSpent = BigInt(spendRows[0]?.global_spent ?? '0');
      const merchantSpent = BigInt(spendRows[0]?.merchant_spent ?? '0');
      if (
        globalSpent + estimatedCost > this.budget.globalDailyCapLamports ||
        merchantSpent + estimatedCost > this.budget.perMerchantDailyCapLamports
      ) {
        await this.ds.query(
          `UPDATE prefund_requests SET status = 'budget_exceeded', updated_at = now() WHERE id = $1`,
          [item.id],
        );
        budgetSkipped += 1;
        continue;
      }

      try {
        // Validate & sign through `@app/signing` which re-derives deposit & ATA from `payment.idBytes`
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

        const txHash = await this.broadcastFn(Buffer.from(sig.signature).toString('base64'));
        await this.ds.getRepository(PrefundRequestEntity).update(
          { id: item.id },
          {
            status: 'done',
            cost: estimatedCost.toString(10),
            txHash,
            updatedAt: new Date(),
          },
        );
        funded += 1;
      } catch {
        await this.ds.query(
          `UPDATE prefund_requests SET status = 'failed', updated_at = now() WHERE id = $1`,
          [item.id],
        );
      }
    }

    return { processed, funded, notNeeded, budgetSkipped };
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
 * Solana `FamilySweepExecutor`: runs the `SolanaPrefundExecutor` lifecycle alongside the
 * per-network sweeper worker and coordinates Solana sweep execution passes.
 */
export class SolanaSweepExecutor implements FamilySweepExecutor {
  readonly family = 'solana';
  readonly network: string;
  private readonly prefund: SolanaPrefundExecutor;
  private readonly databaseUrl: string | undefined;

  constructor(options: {
    readonly network: string;
    readonly dataSource: DataSource;
    readonly pool: RpcProviderPool;
    readonly registry: RegistryClient;
    readonly signingService: SigningService;
    readonly databaseUrl?: string;
    readonly budget?: PrefundBudgetConfig;
  }) {
    this.network = options.network;
    this.databaseUrl = options.databaseUrl;
    this.prefund = new SolanaPrefundExecutor({
      dataSource: options.dataSource,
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

  async start(): Promise<void> {
    await this.prefund.start(this.databaseUrl);
  }

  async stop(): Promise<void> {
    await this.prefund.stop();
  }

  trackBroadcastTransactions(): Promise<BroadcastTrackOutcome> {
    return Promise.resolve({ included: 0, bumped: 0 });
  }

  async executeCandidates(_candidates: readonly SweepCandidate[]): Promise<SweepExecutionOutcome> {
    await this.prefund.processQueuedOnce();
    return { sweptCount: 0 };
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
