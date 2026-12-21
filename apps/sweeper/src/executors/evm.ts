import type { RpcProviderPool } from '@app/chain';
import { SweepJobEntity, SweepTransactionEntity, applyTransition } from '@app/db';
import type { SigningService } from '@app/signing';
import { encodeId } from '@zkpay/core';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/family-evm/sweep';
import type { RegistryClient } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import {
  encodeFunctionData,
  getAddress,
  type Address,
  type Hex,
} from 'viem';
import {
  DEFAULT_SWEEPER_MARGIN,
  DualSourcePriceReader,
  evaluateSweepEconomics,
  getEffectiveSweepThreshold,
} from '../economics.js';
import {
  computeFailureBackoffMs,
  isHeldByFirstSweepRule,
  type SweepCandidate,
} from '../selector.js';
import type { FamilySweepExecutor } from './contract.js';

const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
const BALANCE_OF_SELECTOR = '0x70a08231';

export interface EvmSweeperNetworkConfig {
  readonly network: string;
  readonly maxFeePerGasWei: bigint;
  readonly priorityFeeFloorWei: bigint;
  readonly priorityFeeCapWei: bigint;
  readonly bumpAfterMs: number;
  readonly margin?: number;
  readonly maxBatchItems?: number;
  readonly broadcastUrls: readonly string[];
}

interface EvmReceipt {
  readonly status?: string;
  readonly blockNumber?: string;
}

function encodeBalanceOf(holder: string): Hex {
  const clean = holder.replace(/^0x/i, '').toLowerCase().padStart(64, '0');
  return `${BALANCE_OF_SELECTOR}${clean}`;
}

function assetCaip19ToEvmAddress(assetCaip19: string): Address {
  const erc20Idx = assetCaip19.indexOf('/erc20:');
  if (erc20Idx !== -1) {
    return getAddress(assetCaip19.slice(erc20Idx + '/erc20:'.length));
  }
  return ZERO_ADDRESS;
}

function parseChainIdFromCaip2(caip2: string): number {
  const id = Number.parseInt(caip2.slice('eip155:'.length), 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid eip155 CAIP-2 network "${caip2}"`);
  }
  return id;
}

async function jsonRpcPost<T>(url: string, method: string, params: readonly unknown[]): Promise<T> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!resp.ok) {
    throw new Error(`RPC HTTP ${String(resp.status)} on ${method}`);
  }
  const json = (await resp.json()) as { result?: T; error?: { message?: string } };
  if (json.error !== undefined) {
    throw new Error(`RPC error on ${method}: ${json.error.message ?? 'unknown'}`);
  }
  return json.result as T;
}

/**
 * EVM sweep executor (`SWP-04`, `D-40`, `D-82`, `D-167`):
 * - Bulk-reads live on-chain deposit balances & deployment code state.
 * - Enforces `D-40` 30-minute checkout activity hold before deploying a native-accepting deposit.
 * - Evaluates economics from simulated gas cost * margin (`SWP-02`).
 * - Builds `sweep` / `sweepMany` calldata via `@zkpay/family-evm/sweep` ABI.
 * - Signs in-process via `@app/signing` (`signEip155Sweep`), **persists `sweep_transactions` row
 *   BEFORE broadcasting**, updates `payments.settlement_status = 'pending'`, tracks receipts,
 *   and performs +12.5% same-nonce fee-bump replacement for stuck transactions.
 */
export class EvmSweepExecutor implements FamilySweepExecutor {
  readonly family = 'eip155';
  readonly network: string;
  private readonly ds: DataSource;
  private readonly pool: RpcProviderPool;
  private readonly registry: RegistryClient;
  private readonly signing: SigningService;
  private readonly cfg: EvmSweeperNetworkConfig;
  private readonly priceReader: DualSourcePriceReader | undefined;
  private readonly chainId: number;
  private readonly factoryAddress: Address;
  private readonly nowFn: () => Date;

  constructor(options: {
    readonly dataSource: DataSource;
    readonly pool: RpcProviderPool;
    readonly registry: RegistryClient;
    readonly signingService: SigningService;
    readonly config: EvmSweeperNetworkConfig;
    readonly priceReader?: DualSourcePriceReader;
    readonly nowFn?: () => Date;
  }) {
    this.network = options.config.network;
    this.ds = options.dataSource;
    this.pool = options.pool;
    this.registry = options.registry;
    this.signing = options.signingService;
    this.cfg = options.config;
    this.priceReader = options.priceReader;
    this.chainId = parseChainIdFromCaip2(options.config.network);
    this.nowFn = options.nowFn ?? (() => new Date());

    const dep = options.registry.getSchemeDeployment(options.config.network, 'eip155/1');
    if (dep === undefined || !dep.anchor.startsWith('0x')) {
      throw new Error(`No active eip155/1 factory anchor for "${options.config.network}"`);
    }
    this.factoryAddress = getAddress(dep.anchor);
  }

  private async readOnChainBalance(depositAddr: string, assetCaip19: string): Promise<bigint> {
    const tokenAddr = assetCaip19ToEvmAddress(assetCaip19);
    if (tokenAddr === ZERO_ADDRESS) {
      const { value: hex } = await this.pool.jsonRpc<string>(
        'eth_getBalance',
        [depositAddr, 'latest'],
        { methodClass: 'block' },
      );
      return BigInt(hex);
    }
    const { value: hex } = await this.pool.jsonRpc<string>(
      'eth_call',
      [{ to: tokenAddr, data: encodeBalanceOf(depositAddr) }, 'latest'],
      { methodClass: 'block' },
    );
    return hex === '0x' ? 0n : BigInt(hex);
  }

  private async hasDeployedCode(depositAddr: string): Promise<boolean> {
    const { value: code } = await this.pool.jsonRpc<string>(
      'eth_getCode',
      [depositAddr, 'latest'],
      { methodClass: 'block' },
    );
    return code !== '0x' && code.length > 2;
  }

  private async readCurrentGasFees(): Promise<{
    readonly maxFeePerGas: bigint;
    readonly maxPriorityFeePerGas: bigint;
  }> {
    const { value: gasPriceHex } = await this.pool.jsonRpc<string>('eth_gasPrice', [], {
      methodClass: 'head',
    });
    const baseEst = BigInt(gasPriceHex);
    let priorityFee = this.cfg.priorityFeeFloorWei;
    try {
      const { value: tipHex } = await this.pool.jsonRpc<string>(
        'eth_maxPriorityFeePerGas',
        [],
        { methodClass: 'head' },
      );
      const chainTip = BigInt(tipHex);
      if (chainTip > priorityFee) priorityFee = chainTip;
    } catch {
      // Fallback to floor
    }
    if (priorityFee > this.cfg.priorityFeeCapWei) {
      priorityFee = this.cfg.priorityFeeCapWei;
    }
    const maxFeePerGas = baseEst * 2n + priorityFee;
    return {
      maxFeePerGas:
        maxFeePerGas > this.cfg.maxFeePerGasWei ? this.cfg.maxFeePerGasWei : maxFeePerGas,
      maxPriorityFeePerGas: priorityFee,
    };
  }

  /**
   * Executes one batch sweep pass for eligible EVM candidates (`SWP-04`).
   * Isolates per-candidate simulation/RPC errors so one failing deposit never blocks others.
   */
  async executeCandidates(candidates: readonly SweepCandidate[]): Promise<{
    readonly sweptCount: number;
    readonly skippedCount: number;
    readonly failedCount: number;
    readonly txHash: Hex | null;
  }> {
    if (candidates.length === 0) {
      return { sweptCount: 0, skippedCount: 0, failedCount: 0, txHash: null };
    }

    // Single pending broadcast tx per network (`SWP-03`, `SWP-04`)
    const inFlightRows: Array<{ id: string }> = await this.ds.query(
      `SELECT id FROM sweep_transactions WHERE network = $1 AND status IN ('signed', 'broadcast') LIMIT 1`,
      [this.cfg.network],
    );
    if (inFlightRows.length > 0) {
      return { sweptCount: 0, skippedCount: candidates.length, failedCount: 0, txHash: null };
    }

    const now = this.nowFn();
    const maxBatch = this.cfg.maxBatchItems ?? 50;
    const fees = await this.readCurrentGasFees();

    // Group candidates by deposit so multi-asset deposits sweep together in one item
    const byDeposit = new Map<string, SweepCandidate[]>();
    for (const c of candidates) {
      const key = c.depositAddress.toLowerCase();
      const list = byDeposit.get(key) ?? [];
      list.push(c);
      byDeposit.set(key, list);
    }

    const readyItems: Array<{
      readonly candidate: SweepCandidate;
      readonly destination: Address;
      readonly digestHex32: Hex;
      readonly assets: readonly Address[];
      readonly assetCaip19s: readonly string[];
      readonly digests: readonly Buffer[];
    }> = [];

    let skippedCount = 0;
    let failedCount = 0;

    for (const group of byDeposit.values()) {
      if (readyItems.length >= maxBatch) break;
      const primary = group[0];
      if (primary === undefined) continue;

      try {
        const deployed = await this.hasDeployedCode(primary.depositAddress);
        if (
          isHeldByFirstSweepRule({
            family: 'eip155',
            paymentAsset: primary.paymentAsset,
            kind: primary.kind,
            lastCheckoutActivityAt: primary.lastCheckoutActivityAt,
            depositAlreadyDeployed: deployed,
            now,
          })
        ) {
          skippedCount += group.length;
          continue;
        }

        const payableAssets: Address[] = [];
        const payableCaip19s: string[] = [];

        for (const c of group) {
          const onChainBal = await this.readOnChainBalance(c.depositAddress, c.asset);
          const regAsset = this.registry.getAsset(c.asset);
          const effThreshold = await getEffectiveSweepThreshold(
            this.ds,
            this.registry,
            this.cfg.network,
            c.asset,
            now,
          );

          let assetPriceUsd: number | null = null;
          let expectedCostUsd: number | null = null;
          if (this.priceReader !== undefined && regAsset !== undefined) {
            const [assetQ, nativeQ] = await Promise.all([
              this.priceReader.getPriceUsd(regAsset.symbol),
              this.priceReader.getPriceUsd('ETH'),
            ]);
            if (assetQ !== null && nativeQ !== null) {
              assetPriceUsd = assetQ.priceUsd;
              const estGas = deployed ? 110_000n : 220_000n;
              expectedCostUsd = (Number(estGas * fees.maxFeePerGas) / 1e18) * nativeQ.priceUsd;
            }
          } else {
            // When no external price reader is attached (e.g., local test/Anvil), rely on threshold + dust check
            assetPriceUsd = 1;
            expectedCostUsd = 0;
          }

          const econ = evaluateSweepEconomics({
            balance: onChainBal,
            assetDecimals: regAsset?.decimals ?? 18,
            assetPriceUsd,
            effectiveSweepThreshold: effThreshold,
            expectedCostUsd,
            margin: this.cfg.margin ?? DEFAULT_SWEEPER_MARGIN,
          });

          if (!econ.shouldSweep) {
            skippedCount += 1;
            continue;
          }

          payableAssets.push(assetCaip19ToEvmAddress(c.asset));
          payableCaip19s.push(c.asset);
        }

        if (payableAssets.length === 0) continue;

        const destAddr = getAddress(
          `0x${primary.destinationBytes.toString('hex')}`,
        );
        const digestHex32: Hex = `0x${primary.digestHex}`;

        // Per-item simulation via `eth_call` (`SWP-04`, per-entry isolation!)
        const singleCalldata = encodeFunctionData({
          abi: ZKPAY_DEPOSIT_FACTORY_ABI,
          functionName: 'sweep',
          args: [destAddr, digestHex32, payableAssets],
        });

        await this.pool.jsonRpc<string>(
          'eth_call',
          [{ to: this.factoryAddress, data: singleCalldata }, 'latest'],
          { methodClass: 'block' },
        );

        readyItems.push({
          candidate: primary,
          destination: destAddr,
          digestHex32,
          assets: payableAssets,
          assetCaip19s: payableCaip19s,
          digests: [primary.digest],
        });
      } catch (err) {
        failedCount += 1;
        await this.recordJobFailure(
          primary,
          err instanceof Error ? err.message : 'simulation_failed',
        );
      }
    }

    if (readyItems.length === 0) {
      return { sweptCount: 0, skippedCount, failedCount, txHash: null };
    }

    // Build `sweep` (1 item) or `sweepMany` (>1 items)
    const calldata: Hex =
      readyItems.length === 1 && readyItems[0] !== undefined
        ? encodeFunctionData({
            abi: ZKPAY_DEPOSIT_FACTORY_ABI,
            functionName: 'sweep',
            args: [readyItems[0].destination, readyItems[0].digestHex32, [...readyItems[0].assets]],
          })
        : encodeFunctionData({
            abi: ZKPAY_DEPOSIT_FACTORY_ABI,
            functionName: 'sweepMany',
            args: [
              readyItems.map((item) => ({
                destination: item.destination,
                digest: item.digestHex32,
                assets: [...item.assets],
              })),
            ],
          });

    // Estimate gas with 25% buffer from chain simulation (`D-82`)
    const { value: estGasHex } = await this.pool.jsonRpc<string>(
      'eth_estimateGas',
      [{ to: this.factoryAddress, data: calldata }],
      { methodClass: 'block' },
    );
    const gasLimit = (BigInt(estGasHex) * 125n) / 100n + 25_000n;
    const paymentIds = readyItems.map((item) => encodeId(item.candidate.idBytes));

    // Fetch operator nonce from chain
    const probeSigned = await this.signing.signEip155Sweep({
      network: this.cfg.network,
      chainId: this.chainId,
      to: this.factoryAddress,
      data: calldata,
      value: 0n,
      nonce: 0n,
      gas: gasLimit,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      paymentIds,
      maxFeePerGasCapWei: this.cfg.maxFeePerGasWei,
    });
    const operatorAddr = probeSigned.signerAddress;

    const { value: nonceHex } = await this.pool.jsonRpc<string>(
      'eth_getTransactionCount',
      [operatorAddr, 'pending'],
      { methodClass: 'head' },
    );
    const nonce = BigInt(nonceHex);

    const signed =
      nonce === 0n
        ? probeSigned
        : await this.signing.signEip155Sweep({
            network: this.cfg.network,
            chainId: this.chainId,
            to: this.factoryAddress,
            data: calldata,
            value: 0n,
            nonce,
            gas: gasLimit,
            maxFeePerGas: fees.maxFeePerGas,
            maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
            paymentIds,
            maxFeePerGasCapWei: this.cfg.maxFeePerGasWei,
          });

    const allDigests = readyItems.flatMap((i) => i.digests);
    const feeCapWei = gasLimit * fees.maxFeePerGas;

    // PERSIST SIGNED TRANSACTION & JOBS BEFORE BROADCASTING (`SWP-03`, `SWP-04`)
    const txRowId = await this.ds.transaction(async (mgr) => {
      const txRow = await mgr.getRepository(SweepTransactionEntity).save({
        network: this.cfg.network,
        purpose: 'sweep',
        signerAddress: signed.signerAddress,
        nonce: nonce.toString(10),
        unsigned: Buffer.from(signed.unsignedHex.slice(2), 'hex'),
        rawTx: Buffer.from(signed.rawTxHex.slice(2), 'hex'),
        txHash: signed.txHash,
        feeCap: feeCapWei.toString(10),
        feeParams: {
          gas: gasLimit.toString(10),
          maxFeePerGas: fees.maxFeePerGas.toString(10),
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(10),
          data: calldata,
          paymentIds,
        },
        status: 'signed',
        digests: allDigests,
      });

      for (const item of readyItems) {
        const job = await mgr.getRepository(SweepJobEntity).save({
          network: this.cfg.network,
          depositBytes: item.candidate.depositBytes,
          digests: [...item.digests],
          assets: [...item.assetCaip19s],
          reason: item.candidate.reason,
          state: 'broadcast',
          attempts: 1,
          nextAttemptAt: now,
          sweepTransactionId: txRow.id,
        });

        await applyTransition(mgr, item.candidate.digest, {
          kind: 'sweep',
          sweepJobId: job.id,
        });
      }

      return txRow.id;
    });

    // Broadcast raw signed transaction to configured RPC URLs (`SWP-04`)
    let broadcastOk = false;
    let lastBroadcastErr = 'no_broadcast_urls';
    for (const url of this.cfg.broadcastUrls) {
      try {
        await jsonRpcPost<string>(url, 'eth_sendRawTransaction', [signed.rawTxHex]);
        broadcastOk = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('already known') || msg.toLowerCase().includes('nonce too low')) {
          broadcastOk = true;
        } else {
          lastBroadcastErr = msg;
        }
      }
    }

    if (broadcastOk) {
      await this.ds.query(
        `UPDATE sweep_transactions SET status = 'broadcast', broadcast_at = now() WHERE id = $1`,
        [txRowId],
      );
      return { sweptCount: readyItems.length, skippedCount, failedCount, txHash: signed.txHash };
    }

    await this.ds.transaction(async (mgr) => {
      await mgr.query(
        `UPDATE sweep_transactions SET status = 'expired' WHERE id = $1`,
        [txRowId],
      );
      await mgr.query(
        `UPDATE sweep_jobs SET state = 'failed', last_error = $2, updated_at = now() WHERE sweep_transaction_id = $1`,
        [txRowId, `broadcast_failed:${lastBroadcastErr}`],
      );
    });
    return { sweptCount: 0, skippedCount, failedCount: failedCount + readyItems.length, txHash: null };
  }

  /**
   * Polls receipts for in-flight `broadcast` sweep transactions and performs `+12.5%`
   * same-nonce replacement if stuck past `bumpAfterMs` (`SWP-04`).
   */
  async trackBroadcastTransactions(): Promise<{
    readonly included: number;
    readonly bumped: number;
    readonly reverted: number;
  }> {
    const pending = await this.ds
      .getRepository(SweepTransactionEntity)
      .createQueryBuilder('st')
      .where('st.network = :network', { network: this.cfg.network })
      .andWhere(`st.status = 'broadcast'`)
      .orderBy('st.created_at', 'ASC')
      .getMany();

    let included = 0;
    let bumped = 0;
    let reverted = 0;
    const now = this.nowFn();

    for (const tx of pending) {
      const { value: receipt } = await this.pool.jsonRpc<EvmReceipt | null>(
        'eth_getTransactionReceipt',
        [tx.txHash],
        { methodClass: 'block' },
      );

      if (receipt !== null && receipt.blockNumber !== undefined) {
        const blkNum = BigInt(receipt.blockNumber).toString(10);
        if (receipt.status === '0x1') {
          await this.ds.transaction(async (mgr) => {
            await mgr.query(
              `UPDATE sweep_transactions SET status = 'included', included_block = $2::numeric WHERE id = $1`,
              [tx.id, blkNum],
            );
            await mgr.query(
              `UPDATE sweep_jobs SET state = 'included', updated_at = now() WHERE sweep_transaction_id = $1 AND state = 'broadcast'`,
              [tx.id],
            );
          });
          included += 1;
        } else {
          await this.ds.transaction(async (mgr) => {
            await mgr.query(
              `UPDATE sweep_transactions SET status = 'reverted', included_block = $2::numeric WHERE id = $1`,
              [tx.id, blkNum],
            );
            const jobs = await mgr.getRepository(SweepJobEntity).findBy({ sweepTransactionId: tx.id });
            for (const job of jobs) {
              const nextAttempts = job.attempts + 1;
              job.state = 'failed';
              job.attempts = nextAttempts;
              job.lastError = 'evm_tx_reverted';
              job.nextAttemptAt = new Date(now.getTime() + computeFailureBackoffMs(nextAttempts));
              job.updatedAt = now;
              await mgr.getRepository(SweepJobEntity).save(job);
              for (const d of job.digests) {
                await applyTransition(mgr, d, { kind: 'sweep', sweepJobId: job.id });
              }
            }
          });
          reverted += 1;
        }
        continue;
      }

      // Check fee bump threshold (`bumpAfterMs`)
      if (
        tx.broadcastAt !== null &&
        tx.nonce !== null &&
        now.getTime() - tx.broadcastAt.getTime() >= this.cfg.bumpAfterMs
      ) {
        const feeParams = tx.feeParams as {
          gas?: string;
          maxFeePerGas?: string;
          maxPriorityFeePerGas?: string;
          data?: string;
          paymentIds?: string[];
        };
        if (
          feeParams.gas === undefined ||
          feeParams.maxFeePerGas === undefined ||
          feeParams.maxPriorityFeePerGas === undefined ||
          feeParams.data === undefined ||
          !Array.isArray(feeParams.paymentIds)
        ) {
          continue;
        }

        const oldMaxFee = BigInt(feeParams.maxFeePerGas);
        const oldPriority = BigInt(feeParams.maxPriorityFeePerGas);
        // Raise both by 13% (>= 12.5% required by `@app/signing` & geth)
        const newMaxFee = (oldMaxFee * 113n + 99n) / 100n;
        const newPriority = (oldPriority * 113n + 99n) / 100n;

        if (newMaxFee > this.cfg.maxFeePerGasWei) {
          continue;
        }

        const gas = BigInt(feeParams.gas);
        const replacement = await this.signing.signEip155Sweep({
          network: this.cfg.network,
          chainId: this.chainId,
          to: this.factoryAddress,
          data: feeParams.data as Hex,
          value: 0n,
          nonce: BigInt(tx.nonce),
          gas,
          maxFeePerGas: newMaxFee,
          maxPriorityFeePerGas: newPriority,
          paymentIds: feeParams.paymentIds,
          maxFeePerGasCapWei: this.cfg.maxFeePerGasWei,
          replaces: {
            network: tx.network,
            signerAddress: tx.signerAddress as Address,
            nonce: BigInt(tx.nonce),
            status: 'broadcast',
            maxFeePerGas: oldMaxFee,
            maxPriorityFeePerGas: oldPriority,
          },
        });

        await this.ds.transaction(async (mgr) => {
          const repRow = await mgr.getRepository(SweepTransactionEntity).save({
            network: this.cfg.network,
            purpose: tx.purpose,
            signerAddress: replacement.signerAddress,
            nonce: tx.nonce,
            unsigned: Buffer.from(replacement.unsignedHex.slice(2), 'hex'),
            rawTx: Buffer.from(replacement.rawTxHex.slice(2), 'hex'),
            txHash: replacement.txHash,
            feeCap: (gas * newMaxFee).toString(10),
            feeParams: {
              gas: gas.toString(10),
              maxFeePerGas: newMaxFee.toString(10),
              maxPriorityFeePerGas: newPriority.toString(10),
              data: feeParams.data,
              paymentIds: feeParams.paymentIds,
            },
            replacesId: tx.id,
            status: 'broadcast',
            broadcastAt: now,
            digests: tx.digests,
          });
          await mgr.query(`UPDATE sweep_transactions SET status = 'replaced' WHERE id = $1`, [tx.id]);
          await mgr.query(
            `UPDATE sweep_jobs SET sweep_transaction_id = $2, updated_at = now() WHERE sweep_transaction_id = $1`,
            [tx.id, repRow.id],
          );
        });

        for (const url of this.cfg.broadcastUrls) {
          await jsonRpcPost<string>(url, 'eth_sendRawTransaction', [replacement.rawTxHex]).catch(
            () => {},
          );
        }
        bumped += 1;
      }
    }

    return { included, bumped, reverted };
  }

  private async recordJobFailure(candidate: SweepCandidate, reason: string): Promise<void> {
    const now = this.nowFn();
    const existing = await this.ds
      .getRepository(SweepJobEntity)
      .createQueryBuilder('sj')
      .where('sj.network = :network', { network: this.cfg.network })
      .andWhere('sj.deposit_bytes = :dep', { dep: candidate.depositBytes })
      .andWhere(`sj.state = 'failed'`)
      .orderBy('sj.updated_at', 'DESC')
      .getOne();

    if (existing !== null) {
      const nextAttempts = existing.attempts + 1;
      existing.attempts = nextAttempts;
      existing.lastError = reason.slice(0, 500);
      existing.nextAttemptAt = new Date(now.getTime() + computeFailureBackoffMs(nextAttempts));
      existing.updatedAt = now;
      await this.ds.getRepository(SweepJobEntity).save(existing);
      return;
    }

    await this.ds.getRepository(SweepJobEntity).save({
      network: this.cfg.network,
      depositBytes: candidate.depositBytes,
      digests: [candidate.digest],
      assets: [candidate.asset],
      reason: candidate.reason,
      state: 'failed',
      attempts: 1,
      lastError: reason.slice(0, 500),
      nextAttemptAt: new Date(now.getTime() + computeFailureBackoffMs(1)),
    });
  }
}
