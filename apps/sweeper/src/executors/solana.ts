import { randomUUID } from 'node:crypto';
import type { RpcProviderPool } from '@app/chain';
import {
  OperatorTxEntity,
  PaymentEntity,
  ZKPAY_QUEUES,
  applyTransition,
  parseBullMqConnection,
  refundPrefundBudget,
  reservePrefundBudget,
  setPrefundStatus,
  type PrefundJobData,
} from '@app/db';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { SigningService, SolanaInstructionSummary } from '@app/signing';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signatureBytes,
  type Instruction,
} from '@solana/kit';
import { decodeId, encodeId, type AssetRef } from '@zkpay/core';
import { issueVerifiedAnchor } from '@zkpay/core/adapter-internal';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  computeSolanaFee,
  deriveSolanaAta,
  encodeSolanaAssetTerm,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import {
  buildSweep,
  simulateSweep,
  type SolanaSimulationRpc,
  type SolanaUnsignedSweepPayload,
} from '@zkpay/family-solana/sweep';
import type { RegistryClient } from '@zkpay/registry';
import { Worker } from 'bullmq';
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

const SOLANA_BASE_SIGNATURE_FEE_LAMPORTS = 5_000n;
const DEFAULT_SOLANA_CU_PRICE_CAP_MICRO_LAMPORTS = 100_000n;
const DEFAULT_SIMULATED_CU_FALLBACK = 100_000n;
const MIN_SOLANA_CU_LIMIT = 50_000;
const MAX_SOLANA_CU_LIMIT = 1_400_000;
const SPL_TOKEN_ACCOUNT_SIZE = 165;
const TOKEN_2022_ACCOUNT_TYPE_MINT = 1;
const EXT_DEFAULT_ACCOUNT_STATE = 6;
const EXT_NON_TRANSFERABLE = 9;
const EXT_TRANSFER_HOOK = 14;
const EXT_PAUSABLE_CONFIG = 26;
const TOKEN_ACCOUNT_STATE_FROZEN = 2;

const base58Decoder = getBase58Decoder();
const txEncoder = getTransactionEncoder();

export interface PrefundBudgetConfig {
  readonly network: string;
  readonly globalDailyCapLamports: bigint;
  readonly perMerchantDailyCapLamports: bigint;
  readonly estimatedAtaRentLamports?: bigint;
}

export type PrefundJobOutcome = 'done' | 'not_needed' | 'budget_exceeded' | 'failed';

export type SolanaMintPolicyResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

interface SolanaRpcAccountInfo {
  readonly lamports: number;
  readonly owner: string;
  readonly data: readonly [string, string];
}

interface SolanaLatestBlockhashResp {
  readonly value: {
    readonly blockhash: string;
    readonly lastValidBlockHeight: number;
  };
}

type SolanaSimulateTxResp = Awaited<ReturnType<SolanaSimulationRpc['simulateTransaction']>>;

interface SolanaPriorityFeeSample {
  readonly slot: number;
  readonly prioritizationFee: number;
}

interface SolanaSignatureStatusEntry {
  readonly slot: number;
  readonly err: unknown;
  readonly confirmationStatus?: 'processed' | 'confirmed' | 'finalized' | null;
}

function decodeRpcAccountData(account: SolanaRpcAccountInfo | null): Uint8Array | null {
  if (account === null) return null;
  const raw = account.data[0];
  if (typeof raw !== 'string') return null;
  return new Uint8Array(Buffer.from(raw, 'base64'));
}

function parseSplTokenAccount(data: Uint8Array): {
  readonly amount: bigint;
  readonly frozen: boolean;
} | null {
  if (data.length < SPL_TOKEN_ACCOUNT_SIZE) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    amount: view.getBigUint64(64, true),
    frozen: data[108] === TOKEN_ACCOUNT_STATE_FROZEN,
  };
}

export function evaluateSolanaMintPolicy(
  mintAccount: { readonly owner: string; readonly data: Uint8Array } | null,
): SolanaMintPolicyResult {
  if (mintAccount === null) {
    return { allowed: false, reason: 'mint_missing' };
  }
  if (mintAccount.owner === TOKEN_PROGRAM_ID) {
    return { allowed: true };
  }
  if (mintAccount.owner !== TOKEN_2022_PROGRAM_ID) {
    return { allowed: false, reason: 'unknown_mint_owner' };
  }
  const { data } = mintAccount;
  if (data.length <= SPL_TOKEN_ACCOUNT_SIZE) {
    return { allowed: true };
  }
  if (data[SPL_TOKEN_ACCOUNT_SIZE] !== TOKEN_2022_ACCOUNT_TYPE_MINT) {
    return { allowed: false, reason: 'invalid_token2022_mint_type' };
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = SPL_TOKEN_ACCOUNT_SIZE + 1;
  while (offset + 4 <= data.length) {
    const extType = view.getUint16(offset, true);
    const extLen = view.getUint16(offset + 2, true);
    if (extType === 0 && extLen === 0) {
      break;
    }
    const extStart = offset + 4;
    const extEnd = extStart + extLen;
    if (extEnd > data.length) {
      return { allowed: false, reason: 'malformed_mint_extensions' };
    }
    const extData = data.subarray(extStart, extEnd);
    if (extType === EXT_PAUSABLE_CONFIG) {
      return { allowed: false, reason: 'pausable_mint' };
    }
    if (extType === EXT_NON_TRANSFERABLE) {
      return { allowed: false, reason: 'non_transferable' };
    }
    if (extType === EXT_DEFAULT_ACCOUNT_STATE && extData[0] === TOKEN_ACCOUNT_STATE_FROZEN) {
      return { allowed: false, reason: 'default_account_state_frozen' };
    }
    if (extType === EXT_TRANSFER_HOOK && extData.length >= 64) {
      const hookProgramId = extData.subarray(32, 64);
      if (hookProgramId.some((b) => b !== 0)) {
        return { allowed: false, reason: 'active_transfer_hook' };
      }
    }
    offset = extEnd;
  }

  return { allowed: true };
}

function medianBigInt(values: readonly bigint[]): bigint {
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.floor(sorted.length / 2)] ?? 0n;
}

function summarizeInstructionsForSigning(
  instructions: readonly Instruction[],
): SolanaInstructionSummary[] {
  return instructions.map((ix) => ({
    programId: String(ix.programAddress),
    data: ix.data !== undefined ? Uint8Array.from(ix.data) : new Uint8Array(),
    accountAddresses: (ix.accounts ?? []).map((a) => String(a.address)),
  }));
}

export async function broadcastSolanaWireTx(
  pool: RpcProviderPool,
  wireBase64: string,
): Promise<string> {
  const providers = pool.getProvidersForTransport('json-rpc');
  if (providers.length === 0) {
    throw new Error('No Solana RPC provider configured for broadcast');
  }
  let acceptedSignature: string | null = null;
  let lastError = 'solana_broadcast_failed';

  for (const { url, headers } of providers) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'sendTransaction',
          params: [wireBase64, { encoding: 'base64', preflightCommitment: 'confirmed' }],
        }),
      });
      if (!resp.ok) {
        lastError = `HTTP ${String(resp.status)}`;
        continue;
      }
      const json = (await resp.json()) as { result?: string; error?: { message?: string } };
      if (json.error !== undefined || json.result === undefined) {
        const msg = json.error?.message ?? 'sendTransaction failed';
        if (/already been processed/i.test(msg)) {
          acceptedSignature = acceptedSignature ?? '';
        } else {
          lastError = msg;
        }
        continue;
      }
      acceptedSignature = json.result;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (acceptedSignature === null) {
    throw new Error(lastError);
  }
  return acceptedSignature;
}

function buildCreateIdempotentInstruction(params: {
  readonly payer: string;
  readonly ata: string;
  readonly owner: string;
  readonly mint: string;
  readonly tokenProgram: string;
}): Instruction {
  return {
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM_ID),
    accounts: [
      { address: address(params.payer), role: AccountRole.WRITABLE_SIGNER },
      { address: address(params.ata), role: AccountRole.WRITABLE },
      { address: address(params.owner), role: AccountRole.READONLY },
      { address: address(params.mint), role: AccountRole.READONLY },
      { address: address(SYSTEM_PROGRAM_ID), role: AccountRole.READONLY },
      { address: address(params.tokenProgram), role: AccountRole.READONLY },
    ],
    data: Uint8Array.from([1]),
  };
}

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
      ((b64) => broadcastSolanaWireTx(this.pool, b64));
  }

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
      const feePayerStr = await this.signing.getSolanaSignerAddress();
      const feePayerAddr = address(feePayerStr);
      const { value: bhResp } = await this.pool.jsonRpc<SolanaLatestBlockhashResp>(
        'getLatestBlockhash',
        [{ commitment: 'confirmed' }],
        { methodClass: 'head' },
      );

      const createIx = buildCreateIdempotentInstruction({
        payer: feePayerStr,
        ata: ata.address,
        owner: payment.depositAddress,
        mint: regAsset.contract,
        tokenProgram,
      });

      const txMessage = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(feePayerAddr, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: blockhash(bhResp.value.blockhash),
              lastValidBlockHeight: BigInt(bhResp.value.lastValidBlockHeight),
            },
            m,
          ),
        (m) => appendTransactionMessageInstructions([createIx], m),
      );
      const compiled = compileTransaction(txMessage);

      const sig = await this.signing.signSolanaSweep({
        network: this.budget.network,
        paymentIds: [encodeId(payment.idBytes)],
        estimatedFeeLamports: estimatedCost,
        instructions: summarizeInstructionsForSigning(txMessage.instructions),
        serializedMessage: Uint8Array.from(compiled.messageBytes),
      });

      const signedTx = {
        ...compiled,
        signatures: {
          ...compiled.signatures,
          [feePayerAddr]: signatureBytes(sig.signature),
        },
      };
      const rawWireBytes = Buffer.from(txEncoder.encode(signedTx));
      const wireBase64 = getBase64EncodedWireTransaction(signedTx);
      const preBroadcastTxHash = base58Decoder.decode(sig.signature);

      const preTxRow = await this.ds.getRepository(OperatorTxEntity).save({
        network: this.budget.network,
        purpose: 'prefund',
        signerAddress: formatSolanaAddress(sig.publicKey),
        nonce: null,
        unsigned: Buffer.from(compiled.messageBytes),
        rawTx: rawWireBytes,
        txHash: preBroadcastTxHash,
        feeCap: estimatedCost.toString(10),
        feeParams: {
          ata: ata.address,
          mint: regAsset.contract,
          lastValidBlockHeight: bhResp.value.lastValidBlockHeight,
        },
        status: 'signed',
        digests: [payment.digest],
      });
      opTxId = preTxRow.id;

      const returnedHash = await this.broadcastFn(wireBase64);
      const txHash = returnedHash.length > 0 ? returnedHash : preBroadcastTxHash;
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

export interface SolanaSweepExecutorOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly redisUrl?: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signingService: SigningService;
  readonly budget?: PrefundBudgetConfig;
  readonly margin?: number;
  readonly computeUnitPriceCapMicroLamports?: bigint;
  readonly priceReader?: DualSourcePriceReader;
  readonly broadcastFn?: (serializedTxBase64: string) => Promise<string>;
  readonly logger?: StructuredLogger;
  readonly nowFn?: () => Date;
}

export class SolanaSweepExecutor implements FamilySweepExecutor {
  readonly family = 'solana';
  readonly network: string;
  readonly prefund: SolanaPrefundExecutor;

  private readonly ds: DataSource;
  private readonly redis: Redis;
  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly signing: SigningService;
  private readonly margin: number;
  private readonly cuPriceCapMicroLamports: bigint;
  private readonly priceReader: DualSourcePriceReader | undefined;
  private readonly broadcastFn: (serializedTxBase64: string) => Promise<string>;
  private readonly logger: StructuredLogger;
  private readonly nowFn: () => Date;

  constructor(options: SolanaSweepExecutorOptions) {
    this.network = options.network;
    this.ds = options.dataSource;
    this.redis = options.redis;
    this.pool = options.pool;
    this.registry = options.registry;
    this.signing = options.signingService;
    this.margin = options.margin ?? DEFAULT_SWEEPER_MARGIN;
    this.cuPriceCapMicroLamports =
      options.computeUnitPriceCapMicroLamports ?? DEFAULT_SOLANA_CU_PRICE_CAP_MICRO_LAMPORTS;
    this.priceReader = options.priceReader;
    this.broadcastFn =
      options.broadcastFn ??
      ((b64) => broadcastSolanaWireTx(this.pool, b64));
    this.logger = options.logger ?? createLogger('sweeper', { minLevel: 'warn' });
    this.nowFn = options.nowFn ?? (() => new Date());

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
      ...(options.broadcastFn !== undefined ? { broadcastFn: options.broadcastFn } : {}),
    });
  }

  private async hasInFlightSweepForDigest(digest: Buffer): Promise<boolean> {
    const rows: Array<{ id: string }> = await this.ds.query(
      `SELECT id FROM operator_txs WHERE network = $1 AND purpose = 'sweep' AND status IN ('signed', 'broadcast') AND $2::bytea = ANY(digests) LIMIT 1`,
      [this.network, digest],
    );
    return rows.length > 0;
  }

  private async estimatePriorityFeeMicroLamports(writableAccounts: readonly string[]): Promise<bigint> {
    try {
      const { value: samples } = await this.pool.jsonRpc<readonly SolanaPriorityFeeSample[]>(
        'getRecentPrioritizationFees',
        [writableAccounts.slice(0, 128)],
        { methodClass: 'head' },
      );
      if (samples.length === 0) return 0n;
      const p50 = medianBigInt(
        samples.map((s) => BigInt(Math.max(0, Math.floor(s.prioritizationFee)))),
      );
      return p50 > this.cuPriceCapMicroLamports ? this.cuPriceCapMicroLamports : p50;
    } catch {
      return 0n;
    }
  }

  async executeCandidates(candidates: readonly SweepCandidate[]): Promise<{
    readonly sweptCount: number;
    readonly skippedCount: number;
    readonly failedCount: number;
    readonly txHashes: readonly string[];
  }> {
    if (candidates.length === 0) {
      return { sweptCount: 0, skippedCount: 0, failedCount: 0, txHashes: [] };
    }

    const dep = this.registry.getSchemeDeployment(this.network, 'solana/1');
    if (dep === undefined || dep.anchor.length === 0 || dep.anchor.startsWith('TBD-')) {
      return { sweptCount: 0, skippedCount: candidates.length, failedCount: 0, txHashes: [] };
    }

    const feePayerStr = await this.signing.getSolanaSignerAddress();
    const feePayerAddr = address(feePayerStr);
    const treasuryStr = dep.treasury;
    const treasuryBytes = parseSolanaAddress(treasuryStr);
    const now = this.nowFn();

    let sweptCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const txHashes: string[] = [];
    const seenDepositsInPass = new Set<string>();

    let cachedRent0: bigint | null = null;
    let cachedRentAta: bigint | null = null;
    const getRent0 = async (): Promise<bigint> => {
      if (cachedRent0 === null) {
        const { value } = await this.pool.jsonRpc<number>(
          'getMinimumBalanceForRentExemption',
          [0],
          { methodClass: 'head' },
        );
        cachedRent0 = BigInt(value);
      }
      return cachedRent0;
    };
    const getRentAta = async (): Promise<bigint> => {
      if (cachedRentAta === null) {
        const { value } = await this.pool.jsonRpc<number>(
          'getMinimumBalanceForRentExemption',
          [SPL_TOKEN_ACCOUNT_SIZE],
          { methodClass: 'head' },
        );
        cachedRentAta = BigInt(value);
      }
      return cachedRentAta;
    };

    for (const candidate of candidates) {
      if (seenDepositsInPass.has(candidate.depositAddress)) {
        skippedCount += 1;
        continue;
      }

      if (await this.hasInFlightSweepForDigest(candidate.digest)) {
        skippedCount += 1;
        continue;
      }

      const regAsset = this.registry.getAsset(candidate.asset);
      if (regAsset === undefined) {
        skippedCount += 1;
        continue;
      }

      try {
        const mintStr = regAsset.contract;
        const destinationStr = formatSolanaAddress(candidate.destinationBytes);
        let onChainBalance = 0n;
        let treasuryCanReceiveFee = true;
        let destAtaRentLamports = 0n;
        let assetRef: AssetRef;

        if (mintStr === null) {
          const { value: multi } = await this.pool.jsonRpc<{
            value: readonly (SolanaRpcAccountInfo | null)[];
          }>(
            'getMultipleAccounts',
            [[candidate.depositAddress, destinationStr], { encoding: 'base64', commitment: 'confirmed' }],
            { methodClass: 'block' },
          );
          const depositInfo = multi.value[0] ?? null;
          const destInfo = multi.value[1] ?? null;
          onChainBalance = depositInfo !== null ? BigInt(depositInfo.lamports) : 0n;
          if (onChainBalance <= 1n) {
            skippedCount += 1;
            continue;
          }
          if (destInfo === null || destInfo.lamports === 0) {
            const rentMin0 = await getRent0();
            const split = computeSolanaFee(onChainBalance);
            if (split.merchant < rentMin0) {
              skippedCount += 1;
              continue;
            }
          }
          assetRef = { caip19: candidate.asset, decimals: regAsset.decimals, raw: null };
        } else {
          const tokenProgramStr = regAsset.tokenProgram ?? TOKEN_PROGRAM_ID;
          const tokenProgramBytes = parseSolanaAddress(tokenProgramStr);
          const mintBytes = parseSolanaAddress(mintStr);
          const depositAta = deriveSolanaAta(candidate.depositBytes, tokenProgramBytes, mintBytes);
          const destAta = deriveSolanaAta(candidate.destinationBytes, tokenProgramBytes, mintBytes);
          const treasuryAta = deriveSolanaAta(treasuryBytes, tokenProgramBytes, mintBytes);

          const { value: multi } = await this.pool.jsonRpc<{
            value: readonly (SolanaRpcAccountInfo | null)[];
          }>(
            'getMultipleAccounts',
            [
              [depositAta.address, mintStr, destAta.address, treasuryAta.address],
              { encoding: 'base64', commitment: 'confirmed' },
            ],
            { methodClass: 'block' },
          );

          const depositAtaData = decodeRpcAccountData(multi.value[0] ?? null);
          const parsedDepositAta =
            depositAtaData !== null ? parseSplTokenAccount(depositAtaData) : null;
          if (parsedDepositAta === null || parsedDepositAta.amount <= 1n) {
            skippedCount += 1;
            continue;
          }
          if (parsedDepositAta.frozen) {
            failedCount += 1;
            await recordSweepDepositFailure(
              this.redis,
              this.network,
              candidate.depositBytes,
              'solana_deposit_ata_frozen',
              now,
            );
            continue;
          }

          const mintInfo = multi.value[1] ?? null;
          const mintData = decodeRpcAccountData(mintInfo);
          const mintPolicy = evaluateSolanaMintPolicy(
            mintInfo !== null && mintData !== null
              ? { owner: mintInfo.owner, data: mintData }
              : null,
          );
          if (!mintPolicy.allowed) {
            failedCount += 1;
            this.logger.warn('solana_mint_policy_blocked', {
              network: this.network,
              mint: mintStr,
              reason: mintPolicy.reason,
              deposit: candidate.depositAddress,
            });
            await recordSweepDepositFailure(
              this.redis,
              this.network,
              candidate.depositBytes,
              `mint_policy_blocked:${mintPolicy.reason}`,
              now,
            );
            continue;
          }

          const destAtaData = decodeRpcAccountData(multi.value[2] ?? null);
          if (destAtaData === null) {
            destAtaRentLamports = await getRentAta();
          } else {
            const parsedDestAta = parseSplTokenAccount(destAtaData);
            if (parsedDestAta?.frozen === true) {
              failedCount += 1;
              await recordSweepDepositFailure(
                this.redis,
                this.network,
                candidate.depositBytes,
                'solana_destination_ata_frozen',
                now,
              );
              continue;
            }
          }

          const treasuryAtaData = decodeRpcAccountData(multi.value[3] ?? null);
          const parsedTreasuryAta =
            treasuryAtaData !== null ? parseSplTokenAccount(treasuryAtaData) : null;
          if (parsedTreasuryAta === null || parsedTreasuryAta.frozen) {
            treasuryCanReceiveFee = false;
            this.logger.warn('solana_treasury_ata_unhealthy', {
              network: this.network,
              mint: mintStr,
              treasury_ata: treasuryAta.address,
              frozen: parsedTreasuryAta?.frozen ?? false,
            });
          }

          onChainBalance = parsedDepositAta.amount;
          assetRef = {
            caip19: candidate.asset,
            decimals: regAsset.decimals,
            raw: encodeSolanaAssetTerm(
              tokenProgramStr === TOKEN_2022_PROGRAM_ID ? 'token-2022' : 'token',
              mintStr,
            ),
          };
        }

        const idText = encodeId(candidate.idBytes);
        const decoded = decodeId(idText);
        const verifiedAnchor = issueVerifiedAnchor({
          family: 'solana',
          scheme: 1,
          anchor: decoded.fields.anchor,
          network: decoded.fields.networkRef,
          source: 'chain',
          constants: { programId: dep.anchor, treasury: treasuryStr },
        });

        const { value: bhResp } = await this.pool.jsonRpc<SolanaLatestBlockhashResp>(
          'getLatestBlockhash',
          [{ commitment: 'confirmed' }],
          { methodClass: 'head' },
        );
        const lifetime = {
          blockhash: blockhash(bhResp.value.blockhash),
          lastValidBlockHeight: BigInt(bhResp.value.lastValidBlockHeight),
        };

        const unsigned = buildSweep(decoded, verifiedAnchor, [assetRef], {
          sender: feePayerStr,
          recentBlockhash: lifetime,
          treasury: treasuryStr,
          assetDetails: [
            {
              asset: assetRef,
              amount: onChainBalance,
              treasuryCanReceiveFee,
            },
          ],
        });
        const payload = unsigned.payload as SolanaUnsignedSweepPayload;
        if (payload.v0Message === undefined) {
          throw new Error('Solana buildSweep did not produce a v0 transaction message');
        }

        const simCompiled = compileTransaction(payload.v0Message);
        const simBase64 = getBase64EncodedWireTransaction(simCompiled);
        const simulation = await simulateSweep(simBase64, {
          simulateTransaction: async (encodedTx, config) => {
            const { value } = await this.pool.jsonRpc<SolanaSimulateTxResp>(
              'simulateTransaction',
              [encodedTx, config],
              { methodClass: 'block' },
            );
            return value;
          },
        });
        if (!simulation.ok) {
          failedCount += 1;
          await recordSweepDepositFailure(
            this.redis,
            this.network,
            candidate.depositBytes,
            `solana_simulation_failed:${JSON.stringify(simulation.err)}`,
            now,
          );
          continue;
        }

        const rawUnits = Number(simulation.unitsConsumed ?? DEFAULT_SIMULATED_CU_FALLBACK);
        const cuLimit = Math.max(
          MIN_SOLANA_CU_LIMIT,
          Math.min(MAX_SOLANA_CU_LIMIT, Math.ceil(rawUnits * 1.1)),
        );

        const writableAccounts = new Set<string>([feePayerStr]);
        for (const ix of payload.instructions) {
          for (const acc of ix.accounts ?? []) {
            if (acc.role === AccountRole.WRITABLE || acc.role === AccountRole.WRITABLE_SIGNER) {
              writableAccounts.add(String(acc.address));
            }
          }
        }
        const cuPriceMicroLamports = await this.estimatePriorityFeeMicroLamports([
          ...writableAccounts,
        ]);
        const priorityFeeLamports =
          (BigInt(cuLimit) * cuPriceMicroLamports + 999_999n) / 1_000_000n;
        const expectedCostLamports =
          SOLANA_BASE_SIGNATURE_FEE_LAMPORTS + priorityFeeLamports + destAtaRentLamports;

        const effThreshold = await getEffectiveSweepThreshold(
          this.redis,
          this.registry,
          this.network,
          candidate.asset,
          now,
        );
        let assetPriceUsd: number | null = null;
        let expectedCostUsd: number | null = null;
        if (this.priceReader !== undefined) {
          const [assetQ, solQ] = await Promise.all([
            this.priceReader.getPriceUsd(regAsset.symbol),
            this.priceReader.getPriceUsd('SOL'),
          ]);
          if (assetQ !== null && solQ !== null) {
            assetPriceUsd = assetQ.priceUsd;
            expectedCostUsd = (Number(expectedCostLamports) / 1e9) * solQ.priceUsd;
          }
        } else {
          assetPriceUsd = 1;
          expectedCostUsd = 0;
        }

        const econ = evaluateSweepEconomics({
          balance: onChainBalance,
          assetDecimals: regAsset.decimals,
          assetPriceUsd,
          effectiveSweepThreshold: effThreshold,
          expectedCostUsd,
          margin: this.margin,
        });
        if (!econ.shouldSweep) {
          skippedCount += 1;
          continue;
        }

        let finalMsg = setTransactionMessageComputeUnitLimit(cuLimit, payload.v0Message);
        if (cuPriceMicroLamports > 0n) {
          finalMsg = setTransactionMessageComputeUnitPrice(cuPriceMicroLamports, finalMsg);
        }

        const compiled = compileTransaction(finalMsg);
        const sig = await this.signing.signSolanaSweep({
          network: this.network,
          paymentIds: [idText],
          estimatedFeeLamports: expectedCostLamports,
          instructions: summarizeInstructionsForSigning(finalMsg.instructions),
          serializedMessage: Uint8Array.from(compiled.messageBytes),
        });

        const signedTx = {
          ...compiled,
          signatures: {
            ...compiled.signatures,
            [feePayerAddr]: signatureBytes(sig.signature),
          },
        };
        const rawWireBytes = Buffer.from(txEncoder.encode(signedTx));
        const wireBase64 = getBase64EncodedWireTransaction(signedTx);
        const preBroadcastTxHash = base58Decoder.decode(sig.signature);

        const txRowId = await this.ds.transaction(async (mgr) => {
          const txRow = await mgr.getRepository(OperatorTxEntity).save({
            network: this.network,
            purpose: 'sweep',
            signerAddress: formatSolanaAddress(sig.publicKey),
            nonce: null,
            unsigned: Buffer.from(compiled.messageBytes),
            rawTx: rawWireBytes,
            txHash: preBroadcastTxHash,
            feeCap: expectedCostLamports.toString(10),
            feeParams: {
              cuLimit,
              cuPriceMicroLamports: cuPriceMicroLamports.toString(10),
              destAtaRentLamports: destAtaRentLamports.toString(10),
              lastValidBlockHeight: bhResp.value.lastValidBlockHeight,
              asset: candidate.asset,
            },
            status: 'signed',
            digests: [candidate.digest],
          });

          await applyTransition(mgr, candidate.digest, {
            kind: 'sweep',
            operatorTxId: txRow.id,
          });
          return txRow.id;
        });

        try {
          const returnedHash = await this.broadcastFn(wireBase64);
          const finalHash = returnedHash.length > 0 ? returnedHash : preBroadcastTxHash;
          await this.ds.query(
            `UPDATE operator_txs SET tx_hash = $2, status = 'broadcast', broadcast_at = now(), updated_at = now() WHERE id = $1`,
            [txRowId, finalHash],
          );
          await clearSweepDepositFailure(this.redis, this.network, candidate.depositBytes);
          seenDepositsInPass.add(candidate.depositAddress);
          sweptCount += 1;
          txHashes.push(finalHash);
        } catch (broadcastErr) {
          await this.ds.transaction(async (mgr) => {
            await mgr.query(
              `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = $1`,
              [txRowId],
            );
            await applyTransition(mgr, candidate.digest, {
              kind: 'sweep',
              operatorTxId: txRowId,
            });
          });
          failedCount += 1;
          await recordSweepDepositFailure(
            this.redis,
            this.network,
            candidate.depositBytes,
            `solana_broadcast_failed:${broadcastErr instanceof Error ? broadcastErr.message : String(broadcastErr)}`,
            now,
          );
        }
      } catch (err) {
        failedCount += 1;
        await recordSweepDepositFailure(
          this.redis,
          this.network,
          candidate.depositBytes,
          err instanceof Error ? err.message : 'solana_sweep_failed',
          now,
        );
      }
    }

    return { sweptCount, skippedCount, failedCount, txHashes };
  }

  async trackBroadcastTransactions(): Promise<
    BroadcastTrackOutcome & { readonly reverted: number; readonly expired: number }
  > {
    const pending = await this.ds
      .getRepository(OperatorTxEntity)
      .createQueryBuilder('ot')
      .where('ot.network = :network', { network: this.network })
      .andWhere(`ot.purpose = 'sweep'`)
      .andWhere(`ot.status = 'broadcast'`)
      .orderBy('ot.created_at', 'ASC')
      .getMany();

    if (pending.length === 0) {
      return { included: 0, bumped: 0, reverted: 0, expired: 0 };
    }

    const [{ value: statusResp }, { value: currentBlockHeight }] = await Promise.all([
      this.pool.jsonRpc<{ value: readonly (SolanaSignatureStatusEntry | null)[] }>(
        'getSignatureStatuses',
        [pending.map((tx) => tx.txHash), { searchTransactionHistory: true }],
        { methodClass: 'block' },
      ),
      this.pool.jsonRpc<number>('getBlockHeight', [{ commitment: 'confirmed' }], {
        methodClass: 'head',
      }),
    ]);

    let included = 0;
    let reverted = 0;
    let expired = 0;
    const now = this.nowFn();
    const blockHeightBig = BigInt(currentBlockHeight);

    for (let i = 0; i < pending.length; i += 1) {
      const tx = pending[i];
      if (tx === undefined) continue;
      const status = statusResp.value[i] ?? null;

      if (status !== null) {
        if (status.err !== null) {
          const depRows: Array<{ deposit_bytes: Buffer }> = await this.ds.transaction(async (mgr) => {
            await mgr.query(
              `UPDATE operator_txs SET status = 'reverted', included_block = $2::numeric, updated_at = now() WHERE id = $1`,
              [tx.id, String(status.slot)],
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
          for (const row of depRows) {
            await recordSweepDepositFailure(
              this.redis,
              this.network,
              row.deposit_bytes,
              `solana_tx_reverted:${JSON.stringify(status.err)}`,
              now,
            );
          }
          reverted += 1;
        } else if (
          status.confirmationStatus === 'confirmed' ||
          status.confirmationStatus === 'finalized'
        ) {
          await this.ds.query(
            `UPDATE operator_txs SET status = 'included', included_block = $2::numeric, updated_at = now() WHERE id = $1`,
            [tx.id, String(status.slot)],
          );
          included += 1;
        }
        continue;
      }

      const rawLastValid = (tx.feeParams as { lastValidBlockHeight?: number | string })
        .lastValidBlockHeight;
      if (rawLastValid !== undefined && blockHeightBig > BigInt(rawLastValid)) {
        await this.ds.transaction(async (mgr) => {
          await mgr.query(
            `UPDATE operator_txs SET status = 'expired', updated_at = now() WHERE id = $1`,
            [tx.id],
          );
          for (const d of tx.digests) {
            await applyTransition(mgr, d, { kind: 'sweep', operatorTxId: tx.id });
          }
        });
        expired += 1;
      }
    }

    return { included, bumped: 0, reverted, expired };
  }
}
