import type { OperatorTxEntity } from '@app/db';
import { mapConcurrently } from '@app/domain';
import { eip155SigningDriver, type Eip155SweepRequest } from '@app/signing';
import { encodeId } from '@zkpay/core';
import { getAddress, hexToBytes, parseTransaction, toHex, type Address } from 'viem';
import type { DueBalance, SignedTransaction } from '../sweep-store.js';
import type { CanSign, SweepExecutor, SweepExecutorOptions } from './contract.js';
import { gasLimitOf, planBatches, type SweepItem } from './evm-batch.js';
import { EvmChain, type EvmReceipt } from './evm-chain.js';
import { encodeSweep, listFailures } from './evm-factory.js';
import { offerFor, raiseOffer } from './evm-fees.js';
import { inspect } from './evm-inspection.js';
import { CONCURRENCY } from './inspection.js';
import { cannotPay, spendableOf } from './wallet.js';

const MOST_BALANCES = 50;
const RAISE_FEE_AFTER_MS = 30_000;

type SweepRequest = Omit<Eip155SweepRequest, 'network' | 'to' | 'value'>;
type SweepTerms = Omit<SweepRequest, 'data' | 'paymentIds' | 'replaces'>;

export class EvmSweepExecutor implements SweepExecutor {
  private readonly chain: EvmChain;
  private readonly factory: Address;

  constructor(private readonly options: SweepExecutorOptions) {
    const { network, registry, pool } = options;
    const deployment = registry.getSchemeDeployment(network, 'eip155/1');
    if (deployment === undefined) throw new Error(`No factory contract is known for ${network}`);
    this.factory = getAddress(deployment.anchor);
    this.chain = new EvmChain(network, registry, pool);
  }

  /** What another key signed before ours keeps its fee, and holds up no new sweep. */
  async trackInFlight(canSign: CanSign): Promise<number> {
    const { signing, store } = this.options;
    const inFlight = await store.listInFlight();
    if (inFlight.length === 0) return MOST_BALANCES;
    const wallet = await signing.getAddress(eip155SigningDriver);
    for (const [signer, transactions] of Map.groupBy(inFlight, signerOf)) {
      await this.trackWallet(signer, transactions, () => signer === wallet && canSign());
    }
    const left = await store.listInFlight();
    return left.some((transaction) => signerOf(transaction) === wallet) ? 0 : MOST_BALANCES;
  }

  async sweep(balances: readonly DueBalance[], canSign: CanSign): Promise<void> {
    const { signing, store } = this.options;
    const wallet = await signing.getAddress(eip155SigningDriver);
    const nonce = await this.chain.readNextNonce(wallet);
    if (await store.reopen(wallet, nonce)) return;

    const { funds, ...market } = await this.chain.readMarket(wallet);
    const offer = offerFor(market);
    const batches = await this.chooseBatches(balances, wallet, market.gasPrice);
    let spendable = funds;
    for (const [index, batch] of batches.entries()) {
      const gas = gasLimitOf(batch);
      spendable -= gas * offer.maxFeePerGas;
      if (spendable < 0n) throw cannotPay(wallet);
      if (!canSign()) return;
      if (!(await this.sweepBatch(batch, { ...offer, gas, nonce: nonce + BigInt(index) }))) return;
    }
  }

  private async chooseBatches(
    balances: readonly DueBalance[],
    wallet: Address,
    gasPrice: bigint,
  ): Promise<readonly SweepItem[][]> {
    const { network, logger, store, economics } = this.options;
    const { chain, factory } = this;
    const { sweeps, failures, postponed } = await inspect(balances, {
      network,
      logger,
      chain,
      economics,
      factory,
      wallet,
      gasPrice,
    });
    await store.fail(failures);
    await store.postpone(postponed);

    const { batches, left } = planBatches(sweeps);
    await store.moveToBack(left.map(({ balance }) => balance));
    return batches;
  }

  private async sweepBatch(batch: readonly SweepItem[], terms: SweepTerms): Promise<boolean> {
    const balances = batch.map(({ balance }) => balance);
    const signed = await this.sign({
      ...terms,
      data: encodeSweep(batch.map(({ call }) => call)),
      paymentIds: balances.map(({ idBytes }) => encodeId(idBytes)),
    });
    return this.send(await this.options.store.reserve(signed, balances));
  }

  /** Reads the nonce first. A transaction before it that has no receipt afterwards never gets one. */
  private async trackWallet(
    signer: Address,
    transactions: readonly OperatorTxEntity[],
    canSign: CanSign,
  ): Promise<void> {
    const finalNonce = await this.chain.readFinalNonce(signer);
    const byNonce = [...Map.groupBy(transactions, nonceOf)];
    const isWaiting = await mapConcurrently(byNonce, CONCURRENCY, ([nonce, versions]) =>
      this.trackNonce(versions, nonce < finalNonce),
    );
    const waiting = byNonce.filter((_, index) => isWaiting[index]);
    if (waiting.length > 0) await this.resendNext(signer, new Map(waiting), canSign);
  }

  /** Returns whether one of the versions can still be mined. */
  private async trackNonce(
    versions: readonly OperatorTxEntity[],
    isNonceUsed: boolean,
  ): Promise<boolean> {
    const receipt = await this.chain.findReceipt(versions.map(({ txHash }) => txHash));
    if (receipt !== null) {
      await this.settle(versions, receipt);
      return false;
    }
    if (!isNonceUsed) return true;
    await this.options.store.expire(versions, 'Another transaction took its nonce');
    return false;
  }

  private async settle(
    versions: readonly OperatorTxEntity[],
    { transactionHash, status, logs }: EvmReceipt,
  ): Promise<void> {
    const { store } = this.options;
    const mined = versions.find(({ txHash }) => txHash === transactionHash);
    if (mined === undefined) throw new Error(`A node answered for ${transactionHash} unasked`);
    if (status !== '0x1') {
      const revertReason = 'The transaction was reverted';
      await store.settle(versions, { txHash: transactionHash, revertReason });
      return;
    }
    const sweep = { factory: this.factory, data: parseSweep(mined).data };
    const failures = listFailures(logs, sweep, await store.listClaimed(versions));
    await store.settle(versions, { txHash: transactionHash, failures });
  }

  private async resendNext(
    signer: Address,
    waiting: ReadonlyMap<bigint, readonly OperatorTxEntity[]>,
    canSign: CanSign,
  ): Promise<void> {
    const { store } = this.options;
    const nonce = await this.chain.readNextNonce(signer);
    if (await store.reopen(signer, nonce)) return;
    const behind = [...waiting].filter(([own]) => own > nonce).map(([, versions]) => versions);
    const next = waiting.get(nonce)?.at(-1);
    if (next !== undefined) {
      await this.resend(next, behind.flatMap((versions) => versions.slice(-1)), canSign);
    } else if (behind.length > 0) {
      const reason = `No transaction with nonce ${nonce.toString(10)} is left`;
      await store.expire(behind.flat(), reason);
    }
  }

  /** Whatever keeps it from getting a higher fee, it can still be mined with the one it has. */
  private async resend(
    transaction: OperatorTxEntity,
    behind: readonly OperatorTxEntity[],
    canSign: CanSign,
  ): Promise<void> {
    let raised: OperatorTxEntity | null = null;
    try {
      raised = await this.raiseFee(transaction, behind, canSign);
    } finally {
      await this.send(raised ?? transaction);
    }
  }

  private async raiseFee(
    transaction: OperatorTxEntity,
    behind: readonly OperatorTxEntity[],
    canSign: CanSign,
  ): Promise<OperatorTxEntity | null> {
    const { store, network } = this.options;
    const { status, broadcastAt } = transaction;
    if (broadcastAt === null) return null;
    if (Date.now() - broadcastAt.getTime() < RAISE_FEE_AFTER_MS) return null;
    const signerAddress = signerOf(transaction);
    const nonce = nonceOf(transaction);
    const { data, gas, ...offer } = parseSweep(transaction);
    const { funds, ...market } = await this.chain.readMarket(signerAddress);
    const raised = raiseOffer(offer, market);
    if (raised === null || !canSign()) return null;
    if (gas * raised.maxFeePerGas > spendableOf(funds, behind)) throw cannotPay(signerAddress);
    const paymentIds = await store.listPaymentIds(transaction);
    const signed = await this.sign({
      ...raised,
      nonce,
      gas,
      data,
      paymentIds: paymentIds.map(encodeId),
      replaces: { ...offer, network, signerAddress, nonce, gas, status },
    });
    return store.reserveReplacement(signed, transaction);
  }

  private async sign(request: SweepRequest): Promise<SignedTransaction> {
    const { signing, network } = this.options;
    const { nonce, gas, maxFeePerGas } = request;
    const { signerAddress, rawTxHex, txHash } = await signing.signSweep(eip155SigningDriver, {
      ...request,
      network,
      to: this.factory,
      value: 0n,
    });
    return {
      signerAddress,
      nonce: nonce.toString(10),
      rawTx: Buffer.from(hexToBytes(rawTxHex)),
      txHash,
      feeCap: (gas * maxFeePerGas).toString(10),
    };
  }

  /** Throws when the nodes refuse it, so that the time to the next try grows. */
  private async send(transaction: OperatorTxEntity): Promise<boolean> {
    const result = await this.chain.send(toHex(transaction.rawTx), transaction.txHash);
    await this.options.store.recordReception(transaction, result);
    if (result.reception === 'refused') {
      throw new Error(`The nodes refused ${transaction.txHash}: ${result.reason}`);
    }
    return result.reception === 'accepted';
  }
}

function signerOf({ signerAddress }: OperatorTxEntity): Address {
  return getAddress(signerAddress);
}

function nonceOf({ nonce }: OperatorTxEntity): bigint {
  return BigInt(nonce ?? 0);
}

function parseSweep({
  rawTx,
}: OperatorTxEntity): Omit<SweepRequest, 'nonce' | 'paymentIds' | 'replaces'> {
  const {
    data = '0x',
    gas = 0n,
    maxFeePerGas = 0n,
    maxPriorityFeePerGas = 0n,
  } = parseTransaction(toHex(rawTx) as `0x02${string}`);
  return { data, gas, maxFeePerGas, maxPriorityFeePerGas };
}
