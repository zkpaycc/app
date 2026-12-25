import type { OperatorTxEntity } from '@app/db';
import type { UnsignedEip155SweepTxRequest } from '@app/signing';
import { encodeId } from '@zkpay/core';
import { getAddress, hexToBytes, parseTransaction, toHex, type Address } from 'viem';
import type { DueBalance, SignedTransaction } from '../sweep-store.js';
import type { CanSign, SweepExecutor, SweepExecutorOptions } from './contract.js';
import { gasLimitOf, planBatches } from './evm-batch.js';
import { EvmChain, type EvmReceipt } from './evm-chain.js';
import { encodeSweep, listFailures } from './evm-factory.js';
import { offerFor, raiseOffer } from './evm-fees.js';
import { inspect } from './evm-inspection.js';
import { cannotPay } from './wallet.js';

const MOST_BALANCES = 50;
const RAISE_FEE_AFTER_MS = 30_000;

type SweepRequest = Omit<UnsignedEip155SweepTxRequest, 'network' | 'to' | 'value'>;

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

  async trackInFlight(canSign: CanSign): Promise<number> {
    const { store } = this.options;
    const inFlight = await store.listInFlight();
    if (inFlight.length === 0) return MOST_BALANCES;
    for (const [signer, transactions] of Map.groupBy(inFlight, signerOf)) {
      await this.track(signer, transactions, canSign);
    }
    return (await store.listInFlight()).length === 0 ? MOST_BALANCES : 0;
  }

  async sweep(balances: readonly DueBalance[], canSign: CanSign): Promise<void> {
    const { signing, store, economics } = this.options;
    const wallet = await signing.getEvmSignerAddress();
    const nonce = await this.chain.readNextNonce(wallet);
    const droppedByReorg = await store.findNewest(wallet, nonce);
    if (droppedByReorg !== null) {
      await this.send(droppedByReorg);
      return;
    }

    const { funds, ...market } = await this.chain.readMarket(wallet);
    const offer = offerFor(market);
    const { chain, factory } = this;
    const { gasPrice } = market;
    const { sweeps, failures, postponed } = await inspect(balances, {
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
    let spendable = funds;
    for (const [index, batch] of batches.entries()) {
      const gas = gasLimitOf(batch);
      spendable -= gas * offer.maxFeePerGas;
      if (spendable < 0n) throw cannotPay(wallet);
      if (!canSign()) return;
      const signed = await this.sign({
        ...offer,
        nonce: nonce + BigInt(index),
        gas,
        data: encodeSweep(batch.map(({ call }) => call)),
        paymentIds: batch.map(({ balance }) => encodeId(balance.idBytes)),
      });
      const swept = batch.map(({ balance }) => balance);
      if (!(await this.send(await store.reserve(signed, swept)))) return;
    }
  }

  /** Reads the nonce first. A transaction before it that has no receipt afterwards never gets one. */
  private async track(
    signer: Address,
    transactions: readonly OperatorTxEntity[],
    canSign: CanSign,
  ): Promise<void> {
    const finalNonce = await this.chain.readFinalNonce(signer);
    const pending = new Map<bigint, OperatorTxEntity[]>();
    for (const [nonce, versions] of Map.groupBy(transactions, nonceOf)) {
      const receipt = await this.chain.findReceipt(versions.map(({ txHash }) => txHash));
      if (receipt !== null) await this.settle(versions, receipt);
      else if (nonce >= finalNonce) pending.set(nonce, versions);
      else await this.options.store.expire(versions, 'Another transaction took its nonce');
    }
    if (pending.size > 0) await this.resendNext(signer, pending, canSign);
  }

  private async settle(
    versions: readonly OperatorTxEntity[],
    { transactionHash, status, logs }: EvmReceipt,
  ): Promise<void> {
    const { store } = this.options;
    const mined = versions.find(({ txHash }) => txHash === transactionHash);
    if (mined === undefined) throw new Error(`A node answered for ${transactionHash} unasked`);
    const { factory } = this;
    const { data } = parseSweep(mined);
    await store.settle(versions, {
      txHash: transactionHash,
      ...(status === '0x1'
        ? { failures: listFailures(logs, { factory, data }, await store.listClaimed(versions)) }
        : { revertReason: 'The transaction was reverted' }),
    });
  }

  private async resendNext(
    signer: Address,
    pending: ReadonlyMap<bigint, readonly OperatorTxEntity[]>,
    canSign: CanSign,
  ): Promise<void> {
    const { store } = this.options;
    const nonce = await this.chain.readNextNonce(signer);
    const next = await store.findNewest(signer, nonce);
    if (next !== null) {
      await this.send((await this.raiseFee(next, pending.get(nonce) ?? [], canSign)) ?? next);
      return;
    }
    const unreachable = [...pending].flatMap(([own, versions]) => (own > nonce ? versions : []));
    if (unreachable.length > 0) {
      await store.expire(unreachable, `No transaction with nonce ${nonce.toString(10)} is left`);
    }
  }

  private async raiseFee(
    transaction: OperatorTxEntity,
    versions: readonly OperatorTxEntity[],
    canSign: CanSign,
  ): Promise<OperatorTxEntity | null> {
    const { store, network } = this.options;
    const { status, broadcastAt } = transaction;
    if (status !== 'broadcast' || broadcastAt === null) return null;
    if (Date.now() - broadcastAt.getTime() < RAISE_FEE_AFTER_MS) return null;
    const signerAddress = signerOf(transaction);
    const nonce = nonceOf(transaction);
    const { data, gas, ...offer } = parseSweep(transaction);
    const raised = raiseOffer(offer, await this.chain.readMarket(signerAddress));
    if (raised === null || !canSign()) return null;
    const balances = await store.listClaimed(versions);
    const signed = await this.sign({
      ...raised,
      nonce,
      gas,
      data,
      paymentIds: balances.map(({ idBytes }) => encodeId(idBytes)),
      replaces: { ...offer, network, signerAddress, nonce, status },
    });
    return store.reserveReplacement(signed, transaction);
  }

  private async sign(request: SweepRequest): Promise<SignedTransaction> {
    const { signing, network } = this.options;
    const { nonce, gas, maxFeePerGas } = request;
    const { signerAddress, rawTxHex, txHash } = await signing.signEip155Sweep({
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

function parseSweep({ rawTx }: OperatorTxEntity): Required<
  Pick<SweepRequest, 'data' | 'gas' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>
> {
  const {
    data = '0x',
    gas = 0n,
    maxFeePerGas = 0n,
    maxPriorityFeePerGas = 0n,
  } = parseTransaction(toHex(rawTx) as `0x02${string}`);
  return { data, gas, maxFeePerGas, maxPriorityFeePerGas };
}
