import type { ProviderEntry, RpcProviderPool } from '@app/chain';
import { OperatorTxEntity, applyTransition } from '@app/db';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { SigningService, SuiMoveCallSummary } from '@app/signing';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions';
import type { SuiBalanceBreakdown, SuiCoinObject } from '@zkpay/core';
import {
  SUI_NATIVE_COIN_TYPE,
  formatSuiAddress,
  normalizeSuiAddress,
  schemeConstants as suiSchemeConstants,
} from '@zkpay/family-sui';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import {
  DEFAULT_SWEEPER_MARGIN,
  type DualSourcePriceReader,
  evaluateSweepEconomics,
  getEffectiveSweepThreshold,
} from '../economics.js';
import {
  clearSweepDepositFailure,
  recordSweepDepositFailure,
  type SweepCandidate,
} from '../selector.js';
import type { BroadcastTrackOutcome, FamilySweepExecutor } from './contract.js';

const SUI_MAX_EVENTS_PER_TX = 1024;
const DEFAULT_EVENTS_PER_SWEEP = 8;
const DEFAULT_MAX_BATCH_ITEMS = 50;
const MIN_SUI_GAS_BUDGET_MIST = 1_000_000n;

export function isSuiFundsMovedAbort(errorMessage: string): boolean {
  return (
    errorMessage.includes('MoveAbort') &&
    (errorMessage.includes('funds_accumulator') || errorMessage.includes(', 5)'))
  );
}

export type SuiSimulationOutcome =
  | {
      readonly ok: true;
      readonly computationCost: bigint;
      readonly storageCost: bigint;
      readonly storageRebate: bigint;
    }
  | { readonly ok: false; readonly error: string };

export interface SuiTxStatusResult {
  readonly status: 'pending' | 'included' | 'reverted';
  readonly checkpoint?: bigint;
  readonly error?: string;
}

export interface SuiSweepGrpcClient {
  listCoins(owner: string, coinType: string): Promise<readonly SuiCoinObject[]>;
  getBalance(owner: string, coinType: string): Promise<SuiBalanceBreakdown>;
  getReferenceGasPrice(): Promise<bigint>;
  buildTransaction(tx: Transaction): Promise<Uint8Array>;
  simulateTransaction(tx: Transaction | Uint8Array): Promise<SuiSimulationOutcome>;
  executeTransaction(txBytes: Uint8Array, signature: string): Promise<{ readonly digest: string }>;
  getTransactionStatus(digest: string): Promise<SuiTxStatusResult>;
}

function resolveSuiGrpcNetwork(caip2: string): 'mainnet' | 'testnet' | 'devnet' {
  if (caip2.endsWith(':testnet')) return 'testnet';
  if (caip2.endsWith(':devnet')) return 'devnet';
  return 'mainnet';
}

export function createDefaultSuiSweepGrpcClient(
  { url, headers }: ProviderEntry,
  network: string,
): SuiSweepGrpcClient {
  const client = new SuiGrpcClient({
    baseUrl: url,
    ...(headers !== undefined ? { meta: headers } : {}),
    network: resolveSuiGrpcNetwork(network),
  });

  return {
    async listCoins(owner: string, coinType: string): Promise<readonly SuiCoinObject[]> {
      const normalizedOwner = normalizeSuiAddress(owner);
      const out: SuiCoinObject[] = [];
      let cursor: string | null | undefined = null;
      for (;;) {
        const page = await client.listCoins({
          owner: normalizedOwner,
          coinType,
          cursor,
        });
        for (const coin of page.objects) {
          out.push({
            coinObjectId: normalizeSuiAddress(coin.objectId),
            version: coin.version,
            digest: coin.digest,
            balance: BigInt(coin.balance),
          });
        }
        if (!page.hasNextPage || page.cursor === null) {
          break;
        }
        cursor = page.cursor;
      }
      return out;
    },

    async getBalance(owner: string, coinType: string): Promise<SuiBalanceBreakdown> {
      const res = await client.getBalance({
        owner: normalizeSuiAddress(owner),
        coinType,
      });
      return {
        totalBalance: BigInt(res.balance.balance),
        coinObjectsBalance: BigInt(res.balance.coinBalance),
        addressBalance: BigInt(res.balance.addressBalance),
      };
    },

    async getReferenceGasPrice(): Promise<bigint> {
      const res = await client.getReferenceGasPrice();
      return BigInt(res.referenceGasPrice);
    },

    async buildTransaction(tx: Transaction): Promise<Uint8Array> {
      return tx.build({ client });
    },

    async simulateTransaction(tx: Transaction | Uint8Array): Promise<SuiSimulationOutcome> {
      try {
        const res = await client.simulateTransaction({
          transaction: tx,
          include: { effects: true },
        });
        if (res.$kind === 'FailedTransaction') {
          return {
            ok: false,
            error: res.FailedTransaction.status.error?.message ?? 'sui_simulation_failed',
          };
        }
        const gasUsed = res.Transaction.effects.gasUsed;
        return {
          ok: true,
          computationCost: BigInt(gasUsed.computationCost),
          storageCost: BigInt(gasUsed.storageCost),
          storageRebate: BigInt(gasUsed.storageRebate),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async executeTransaction(
      txBytes: Uint8Array,
      signature: string,
    ): Promise<{ readonly digest: string }> {
      const res = await client.executeTransaction({
        transaction: txBytes,
        signatures: [signature],
        include: { effects: true },
      });
      if (res.$kind === 'FailedTransaction') {
        throw new Error(res.FailedTransaction.status.error?.message ?? 'sui_execute_failed');
      }
      return { digest: res.Transaction.digest };
    },

    async getTransactionStatus(digest: string): Promise<SuiTxStatusResult> {
      try {
        const res = await client.getTransaction({
          digest,
          include: { effects: true },
        });
        if (res.$kind === 'FailedTransaction') {
          const cp = res.FailedTransaction.checkpoint;
          const errMsg = res.FailedTransaction.status.error?.message ?? 'sui_tx_failed';
          return {
            status: 'reverted',
            ...(cp !== null ? { checkpoint: BigInt(cp) } : {}),
            error: errMsg,
          };
        }
        const cp = res.Transaction.checkpoint;
        return {
          status: 'included',
          ...(cp !== null ? { checkpoint: BigInt(cp) } : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not found|NOT_FOUND/i.test(msg)) {
          return { status: 'pending' };
        }
        throw err;
      }
    },
  };
}

interface PreparedSuiSweepItem {
  readonly candidate: SweepCandidate;
  readonly coinType: string;
  readonly destination: string;
  readonly digestBytes: readonly number[];
  readonly coins: readonly SuiCoinObject[];
  readonly coinsTotal: bigint;
  readonly addressBalance: bigint;
  readonly feeValueUsd: number;
}

function buildSuiSweepPtb(params: {
  readonly sender: string;
  readonly packageId: string;
  readonly registryId: string;
  readonly items: readonly PreparedSuiSweepItem[];
  readonly gasPrice?: bigint;
  readonly gasBudget?: bigint;
}): { readonly tx: Transaction; readonly calls: readonly SuiMoveCallSummary[] } {
  const constants = suiSchemeConstants();
  const tx = new Transaction();
  tx.setSender(params.sender);
  if (params.gasPrice !== undefined) {
    tx.setGasPrice(params.gasPrice);
  }
  if (params.gasBudget !== undefined) {
    tx.setGasBudget(params.gasBudget);
  }

  const calls: SuiMoveCallSummary[] = [];

  for (const item of params.items) {
    if (item.coins.length > 0 && item.coinsTotal > 1n) {
      const receivingElements = item.coins.map((c) =>
        tx.receivingRef({
          objectId: c.coinObjectId,
          version: c.version,
          digest: c.digest,
        }),
      );
      const receivingVec = tx.makeMoveVec({
        type: `0x2::transfer::Receiving<0x2::coin::Coin<${item.coinType}>>`,
        elements: receivingElements,
      });
      tx.moveCall({
        target: `${params.packageId}::${constants.registryModule}::sweep_coins`,
        typeArguments: [item.coinType],
        arguments: [
          tx.object(params.registryId),
          tx.object(constants.freezeListObjectId),
          tx.pure.address(item.destination),
          tx.pure.vector('u8', [...item.digestBytes]),
          receivingVec,
        ],
      });
      calls.push({
        packageId: params.packageId,
        module: constants.registryModule,
        functionName: 'sweep_coins',
      });
    }

    if (item.addressBalance > 1n) {
      tx.moveCall({
        target: `${params.packageId}::${constants.registryModule}::sweep_balance`,
        typeArguments: [item.coinType],
        arguments: [
          tx.object(params.registryId),
          tx.object(constants.freezeListObjectId),
          tx.object(constants.accumulatorRootObjectId),
          tx.pure.address(item.destination),
          tx.pure.vector('u8', [...item.digestBytes]),
        ],
      });
      calls.push({
        packageId: params.packageId,
        module: constants.registryModule,
        functionName: 'sweep_balance',
      });
    }
  }

  return { tx, calls };
}

function computeGasBudgetMist(sim: Extract<SuiSimulationOutcome, { ok: true }>): {
  readonly netCostMist: bigint;
  readonly gasBudgetMist: bigint;
} {
  const gross = sim.computationCost + sim.storageCost;
  const net = gross > sim.storageRebate ? gross - sim.storageRebate : sim.computationCost;
  const budgetBase = gross > MIN_SUI_GAS_BUDGET_MIST ? gross : MIN_SUI_GAS_BUDGET_MIST;
  const gasBudgetMist = (budgetBase * 120n + 99n) / 100n;
  return { netCostMist: net, gasBudgetMist };
}

export interface SuiSweepExecutorOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signingService: SigningService;
  readonly grpcClient?: SuiSweepGrpcClient;
  readonly margin?: number;
  readonly maxBatchItems?: number;
  readonly eventsPerSweep?: number;
  readonly priceReader?: DualSourcePriceReader;
  readonly logger?: StructuredLogger;
  readonly nowFn?: () => Date;
}

export class SuiSweepExecutor implements FamilySweepExecutor {
  readonly family = 'sui';
  readonly network: string;

  private readonly ds: DataSource;
  private readonly redis: Redis;
  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly signing: SigningService;
  private readonly margin: number;
  private readonly maxBatchItems: number;
  private readonly priceReader: DualSourcePriceReader | undefined;
  private readonly logger: StructuredLogger;
  private readonly nowFn: () => Date;
  private grpcClientInstance: SuiSweepGrpcClient | undefined;

  constructor(options: SuiSweepExecutorOptions) {
    this.network = options.network;
    this.ds = options.dataSource;
    this.redis = options.redis;
    this.pool = options.pool;
    this.registry = options.registry;
    this.signing = options.signingService;
    this.margin = options.margin ?? DEFAULT_SWEEPER_MARGIN;
    const eventsPerSweep = Math.max(1, options.eventsPerSweep ?? DEFAULT_EVENTS_PER_SWEEP);
    const eventCappedItems = Math.max(1, Math.floor(SUI_MAX_EVENTS_PER_TX / eventsPerSweep));
    this.maxBatchItems = Math.min(options.maxBatchItems ?? DEFAULT_MAX_BATCH_ITEMS, eventCappedItems);
    this.priceReader = options.priceReader;
    this.logger = options.logger ?? createLogger('sweeper', { minLevel: 'warn' });
    this.nowFn = options.nowFn ?? (() => new Date());
    this.grpcClientInstance = options.grpcClient;
  }

  private getGrpcClient(): SuiSweepGrpcClient {
    if (this.grpcClientInstance !== undefined) {
      return this.grpcClientInstance;
    }
    const grpcProvider =
      this.pool.getProvidersForTransport('grpc')[0] ?? this.pool.providers[0];
    if (grpcProvider === undefined) {
      throw new Error(`No Sui gRPC provider configured for ${this.network}`);
    }
    this.grpcClientInstance = createDefaultSuiSweepGrpcClient(grpcProvider, this.network);
    return this.grpcClientInstance;
  }

  async executeCandidates(candidates: readonly SweepCandidate[]): Promise<{
    readonly sweptCount: number;
    readonly skippedCount: number;
    readonly failedCount: number;
    readonly txHash: string | null;
  }> {
    if (candidates.length === 0) {
      return { sweptCount: 0, skippedCount: 0, failedCount: 0, txHash: null };
    }

    const inFlightRows: Array<{ id: string }> = await this.ds.query(
      `SELECT id FROM operator_txs WHERE network = $1 AND purpose = 'sweep' AND status IN ('signed', 'broadcast') LIMIT 1`,
      [this.network],
    );
    if (inFlightRows.length > 0) {
      return { sweptCount: 0, skippedCount: candidates.length, failedCount: 0, txHash: null };
    }

    const dep = this.registry.getSchemeDeployment(this.network, 'sui/1');
    const rawPkg = dep?.['packageId'];
    if (
      dep === undefined ||
      typeof rawPkg !== 'string' ||
      rawPkg.length === 0 ||
      dep.anchor.startsWith('TBD-')
    ) {
      return { sweptCount: 0, skippedCount: candidates.length, failedCount: 0, txHash: null };
    }

    const packageId = normalizeSuiAddress(rawPkg);
    const registryId = normalizeSuiAddress(dep.anchor);
    const sender = await this.signing.getSuiSignerAddress();
    const grpc = this.getGrpcClient();
    const refGasPrice = await grpc.getReferenceGasPrice();
    const now = this.nowFn();

    const suiPriceUsd =
      this.priceReader !== undefined
        ? (await this.priceReader.getPriceUsd('SUI'))?.priceUsd ?? null
        : 0;

    const prepared: PreparedSuiSweepItem[] = [];
    let skippedCount = 0;
    let failedCount = 0;

    for (const candidate of candidates) {
      if (prepared.length >= this.maxBatchItems) break;

      const regAsset = this.registry.getAsset(candidate.asset);
      if (regAsset === undefined) {
        skippedCount += 1;
        continue;
      }
      const coinType = regAsset.contract ?? SUI_NATIVE_COIN_TYPE;

      try {
        const [coins, bal] = await Promise.all([
          grpc.listCoins(candidate.depositAddress, coinType),
          grpc.getBalance(candidate.depositAddress, coinType),
        ]);
        let coinsTotal = 0n;
        for (const c of coins) coinsTotal += c.balance;
        const addressBalance = bal.addressBalance;
        const totalBalance =
          (coinsTotal > 1n ? coinsTotal : 0n) + (addressBalance > 1n ? addressBalance : 0n);

        if (totalBalance <= 1n) {
          skippedCount += 1;
          continue;
        }

        const effThreshold = await getEffectiveSweepThreshold(
          this.redis,
          this.registry,
          this.network,
          candidate.asset,
          now,
        );
        let assetPriceUsd: number | null = null;
        if (this.priceReader !== undefined) {
          const quote = await this.priceReader.getPriceUsd(regAsset.symbol);
          assetPriceUsd = quote?.priceUsd ?? null;
        } else {
          assetPriceUsd = 1;
        }

        const preliminaryEcon = evaluateSweepEconomics({
          balance: totalBalance,
          assetDecimals: regAsset.decimals,
          assetPriceUsd,
          effectiveSweepThreshold: effThreshold,
          expectedCostUsd: suiPriceUsd === null ? null : 0,
          margin: this.margin,
        });
        if (!preliminaryEcon.shouldSweep) {
          skippedCount += 1;
          continue;
        }

        prepared.push({
          candidate,
          coinType,
          destination: formatSuiAddress(candidate.destinationBytes),
          digestBytes: Array.from(candidate.digest),
          coins: coinsTotal > 1n ? coins : [],
          coinsTotal: coinsTotal > 1n ? coinsTotal : 0n,
          addressBalance: addressBalance > 1n ? addressBalance : 0n,
          feeValueUsd: preliminaryEcon.feeValueUsd ?? 0,
        });
      } catch (err) {
        failedCount += 1;
        await recordSweepDepositFailure(
          this.redis,
          this.network,
          candidate.depositBytes,
          err instanceof Error ? err.message : 'sui_balance_read_failed',
          now,
        );
      }
    }

    if (prepared.length === 0) {
      return { sweptCount: 0, skippedCount, failedCount, txHash: null };
    }

    let survivors = [...prepared];
    let simResult = await grpc.simulateTransaction(
      buildSuiSweepPtb({ sender, packageId, registryId, items: survivors, gasPrice: refGasPrice }).tx,
    );

    if (!simResult.ok) {
      const verifiedSurvivors: PreparedSuiSweepItem[] = [];
      for (const item of survivors) {
        const singleSim = await grpc.simulateTransaction(
          buildSuiSweepPtb({ sender, packageId, registryId, items: [item], gasPrice: refGasPrice })
            .tx,
        );
        if (singleSim.ok) {
          verifiedSurvivors.push(item);
        } else if (isSuiFundsMovedAbort(singleSim.error)) {
          skippedCount += 1;
        } else {
          failedCount += 1;
          this.logger.warn('sui_sweep_item_aborted', {
            network: this.network,
            deposit: item.candidate.depositAddress,
            coin_type: item.coinType,
            error: singleSim.error,
          });
          await recordSweepDepositFailure(
            this.redis,
            this.network,
            item.candidate.depositBytes,
            singleSim.error,
            now,
          );
        }
      }
      survivors = verifiedSurvivors;
      if (survivors.length === 0) {
        return { sweptCount: 0, skippedCount, failedCount, txHash: null };
      }
      simResult = await grpc.simulateTransaction(
        buildSuiSweepPtb({ sender, packageId, registryId, items: survivors, gasPrice: refGasPrice })
          .tx,
      );
      if (!simResult.ok) {
        if (!isSuiFundsMovedAbort(simResult.error)) {
          for (const item of survivors) {
            failedCount += 1;
            await recordSweepDepositFailure(
              this.redis,
              this.network,
              item.candidate.depositBytes,
              simResult.error,
              now,
            );
          }
        }
        return { sweptCount: 0, skippedCount, failedCount, txHash: null };
      }
    }

    while (survivors.length > 0 && this.priceReader !== undefined && suiPriceUsd !== null) {
      const { netCostMist } = computeGasBudgetMist(simResult);
      const batchCostUsd = (Number(netCostMist) / 1e9) * suiPriceUsd;
      const totalFeeUsd = survivors.reduce((acc, item) => acc + item.feeValueUsd, 0);
      if (totalFeeUsd >= batchCostUsd * this.margin) {
        break;
      }
      survivors.sort((a, b) => a.feeValueUsd - b.feeValueUsd);
      const dropped = survivors.shift();
      if (dropped !== undefined) skippedCount += 1;
      if (survivors.length === 0) {
        return { sweptCount: 0, skippedCount, failedCount, txHash: null };
      }
      const nextSim = await grpc.simulateTransaction(
        buildSuiSweepPtb({ sender, packageId, registryId, items: survivors, gasPrice: refGasPrice })
          .tx,
      );
      if (!nextSim.ok) {
        return { sweptCount: 0, skippedCount: skippedCount + survivors.length, failedCount, txHash: null };
      }
      simResult = nextSim;
    }

    const { gasBudgetMist } = computeGasBudgetMist(simResult);
    const { tx: finalTx, calls } = buildSuiSweepPtb({
      sender,
      packageId,
      registryId,
      items: survivors,
      gasPrice: refGasPrice,
      gasBudget: gasBudgetMist,
    });

    const txBytes = await grpc.buildTransaction(finalTx);
    const preBroadcastDigest = TransactionDataBuilder.getDigestFromBytes(txBytes);
    const signed = await this.signing.signSuiSweep({
      network: this.network,
      calls,
      txBytes,
      estimatedGasMist: gasBudgetMist,
    });

    const uniqueDigests: Buffer[] = [];
    const seenDigestHex = new Set<string>();
    for (const item of survivors) {
      if (!seenDigestHex.has(item.candidate.digestHex)) {
        seenDigestHex.add(item.candidate.digestHex);
        uniqueDigests.push(item.candidate.digest);
      }
    }

    const txRowId = await this.ds.transaction(async (mgr) => {
      const txRow = await mgr.getRepository(OperatorTxEntity).save({
        network: this.network,
        purpose: 'sweep',
        signerAddress: signed.suiAddress,
        nonce: null,
        unsigned: Buffer.from(txBytes),
        rawTx: Buffer.from(signed.serializedSignature, 'base64'),
        txHash: preBroadcastDigest,
        feeCap: gasBudgetMist.toString(10),
        feeParams: {
          gasPrice: refGasPrice.toString(10),
          gasBudget: gasBudgetMist.toString(10),
          callCount: calls.length,
        },
        status: 'signed',
        digests: uniqueDigests,
      });

      for (const digest of uniqueDigests) {
        await applyTransition(mgr, digest, {
          kind: 'sweep',
          operatorTxId: txRow.id,
        });
      }
      return txRow.id;
    });

    try {
      const exec = await grpc.executeTransaction(txBytes, signed.serializedSignature);
      const finalDigest = exec.digest.length > 0 ? exec.digest : preBroadcastDigest;
      await this.ds.query(
        `UPDATE operator_txs SET tx_hash = $2, status = 'broadcast', broadcast_at = now(), updated_at = now() WHERE id = $1`,
        [txRowId, finalDigest],
      );
      for (const item of survivors) {
        await clearSweepDepositFailure(this.redis, this.network, item.candidate.depositBytes);
      }
      return {
        sweptCount: survivors.length,
        skippedCount,
        failedCount,
        txHash: finalDigest,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.ds.transaction(async (mgr) => {
        await mgr.query(
          `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = $1`,
          [txRowId],
        );
        for (const digest of uniqueDigests) {
          await applyTransition(mgr, digest, {
            kind: 'sweep',
            operatorTxId: txRowId,
          });
        }
      });
      if (!isSuiFundsMovedAbort(errMsg)) {
        for (const item of survivors) {
          failedCount += 1;
          await recordSweepDepositFailure(
            this.redis,
            this.network,
            item.candidate.depositBytes,
            `sui_execute_failed:${errMsg}`,
            now,
          );
        }
      }
      return { sweptCount: 0, skippedCount, failedCount, txHash: null };
    }
  }

  async trackBroadcastTransactions(): Promise<BroadcastTrackOutcome & { readonly reverted: number }> {
    const pending = await this.ds
      .getRepository(OperatorTxEntity)
      .createQueryBuilder('ot')
      .where('ot.network = :network', { network: this.network })
      .andWhere(`ot.purpose = 'sweep'`)
      .andWhere(`ot.status = 'broadcast'`)
      .orderBy('ot.created_at', 'ASC')
      .getMany();

    if (pending.length === 0) {
      return { included: 0, bumped: 0, reverted: 0 };
    }

    const grpc = this.getGrpcClient();
    const now = this.nowFn();
    let included = 0;
    let reverted = 0;

    for (const tx of pending) {
      const res = await grpc.getTransactionStatus(tx.txHash);
      if (res.status === 'included') {
        await this.ds.query(
          `UPDATE operator_txs SET status = 'included', included_block = $2::numeric, updated_at = now() WHERE id = $1`,
          [tx.id, res.checkpoint !== undefined ? res.checkpoint.toString(10) : null],
        );
        included += 1;
      } else if (res.status === 'reverted') {
        const errMsg = res.error ?? 'sui_tx_reverted';
        const depRows: Array<{ deposit_bytes: Buffer }> = await this.ds.transaction(async (mgr) => {
          await mgr.query(
            `UPDATE operator_txs SET status = 'reverted', included_block = $2::numeric, updated_at = now() WHERE id = $1`,
            [tx.id, res.checkpoint !== undefined ? res.checkpoint.toString(10) : null],
          );
          for (const d of tx.digests) {
            await applyTransition(mgr, d, { kind: 'sweep', operatorTxId: tx.id });
          }
          if (tx.digests.length === 0) return [];
          return mgr.query(
            `SELECT DISTINCT deposit_bytes FROM payments WHERE digest = ANY($1::bytea[])`,
            [tx.digests],
          );
        });
        if (!isSuiFundsMovedAbort(errMsg)) {
          for (const row of depRows) {
            await recordSweepDepositFailure(
              this.redis,
              this.network,
              row.deposit_bytes,
              errMsg,
              now,
            );
          }
        }
        reverted += 1;
      }
    }

    return { included, bumped: 0, reverted };
  }
}
