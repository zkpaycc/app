import { resultOf } from '@app/chain';
import {
  CANCEL_GAS,
  SigningPolicyError,
  eip155SigningDriver,
  highestFeePerGasFor,
  type Eip155SweepRequest,
} from '@app/signing';
import { encodeId } from '@zkpay/core';
import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hexToBytes,
  numberToHex,
  parseTransaction,
  toHex,
  zeroAddress,
  type Address,
} from 'viem';
import { cannotPay } from '../../core/error-policy.js';
import type {
  AccountState,
  AdapterCapabilities,
  AdapterOptions,
  BroadcastOutcome,
  CancelOutcome,
  ItemRef,
  PreparedItem,
  PreparedTx,
  RefusalCategory,
  ReplacementOutcome,
  SignedTx,
  SimulationOutcome,
  TrackedTx,
  TransferItem,
  TxAdapter,
  TxStatus,
} from '../../core/adapter.js';
import { EvmChain, type Question } from './evm-chain.js';
import {
  GAS_PER_BATCH,
  MOST_GAS,
  encodeBatch,
  encodeRefusedBatch,
  encodeSweep,
  gasLimitOf,
  listFailures,
  toSweepCall,
  type BatchedSweepCall,
  type SweepCall,
} from './evm-factory.js';
import { cancelOfferFor, offerFor, raiseOffer, type GasOffer } from './evm-fees.js';

export interface EvmContext extends AccountState {
  readonly wallet: Address;
  readonly nonce: bigint;
  readonly gasPrice: bigint;
  readonly opL1Fee: bigint;
  readonly offer: GasOffer;
}

export interface EvmPreparedBalance extends PreparedItem {
  readonly call: BatchedSweepCall;
}

const EVM_CAPABILITIES: AdapterCapabilities = {
  maxBatchSize: 20,
  maxBatchWeight: GAS_PER_BATCH,
  workerConcurrency: 1,
  accountModel: 'nonce',
  supportsReplacement: true,
  supportsCancel: true,
  synchronousFinality: false,
};

const OP_GAS_PRICE_ORACLE_ABI = [
  {
    type: 'function',
    name: 'getL1Fee',
    stateMutability: 'view',
    inputs: [{ name: '_data', type: 'bytes' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

interface OpL1FeeConfig {
  readonly oracle: Address;
  readonly dataBytes: number;
}

const DEFAULT_OP_L1_DATA_BYTES = 224;

export class EvmSweepAdapter implements TxAdapter<EvmPreparedBalance, EvmContext> {
  readonly network: string;
  readonly capabilities = EVM_CAPABILITIES;

  private readonly chain: EvmChain;
  private readonly factory: Address;
  private readonly maxFeePerGasCap: bigint;
  private readonly opL1Fee: OpL1FeeConfig | undefined;

  constructor(private readonly options: AdapterOptions) {
    const { network, registry, pool } = options;
    this.network = network;
    const deployment = registry.getSchemeDeployment(network, 'eip155/1');
    if (deployment === undefined) throw new Error(`No factory contract is known for ${network}`);
    this.factory = getAddress(deployment.anchor);
    this.maxFeePerGasCap = highestFeePerGasFor(registry, network);
    const fees = registry.getNetwork(network)?.fees;
    if (
      fees?.['l1FeeMethod'] === 'opGasPriceOracle' &&
      typeof fees['l1FeeOracle'] === 'string'
    ) {
      const configuredBytes = fees['l1DataBytes'];
      const dataBytes =
        typeof configuredBytes === 'number' && Number.isInteger(configuredBytes) && configuredBytes >= 0
          ? configuredBytes
          : DEFAULT_OP_L1_DATA_BYTES;
      this.opL1Fee = { oracle: getAddress(fees['l1FeeOracle']), dataBytes };
    }
    this.chain = new EvmChain(network, registry, pool);
  }

  getSignerAddress(): Promise<string> {
    return this.options.signing.getAddress(eip155SigningDriver);
  }

  async getAccountState(wallet: string, inFlightFeeCaps: bigint): Promise<EvmContext> {
    const signer = getAddress(wallet);
    const nonce = await this.chain.readNextNonce(signer);
    const { funds, ...market } = await this.chain.readMarket(signer);
    const opL1Fee = await this.readOpL1Fee();
    const offer = offerFor(market, this.maxFeePerGasCap);
    return {
      wallet: signer,
      nonce,
      gasPrice: market.gasPrice,
      opL1Fee,
      offer,
      spendableNative: funds - inFlightFeeCaps,
      reorgFromNonce: nonce,
    };
  }

  async simulate(
    balance: TransferItem,
    context: EvmContext,
  ): Promise<SimulationOutcome<EvmPreparedBalance>> {
    const { asset, threshold, attempts } = balance;
    const call = toSweepCall(balance);
    const isRetry = attempts > 0;
    const answers = await this.chain.ask('simulation', {
      amount: readAmount(balance, call),
      sweep: estimateSweep(call, context.wallet, this.factory),
      ...(isRetry && { payout: estimatePayout(balance, call) }),
      ...(isRetry && paysInCoin(call) && { code: readCode(call.destination) }),
    });

    const amount = BigInt(resultOf(answers.amount));
    if (amount < threshold) return { kind: 'skip', reason: 'below_threshold_on_chain' };

    const { payout, sweep, code } = answers;
    if (payout?.ok === false) {
      return { kind: 'failed', reason: `The payout would be refused: ${payout.error.message}` };
    }
    if (!sweep.ok) {
      return { kind: 'failed', reason: sweep.error.message };
    }

    const runsCode = code !== undefined && resultOf(code) !== '0x';
    const needed = BigInt(sweep.result) + BigInt(runsCode && payout ? payout.result : 0);
    if (needed > MOST_GAS) {
      return { kind: 'failed', reason: 'The sweep needs more gas than a transaction may use' };
    }

    const gasLimit = (needed * 5n) / 4n;
    const estimatedCostNative = needed * context.gasPrice + context.opL1Fee;

    return {
      kind: 'ready',
      prepared: {
        item: { ...balance, asset },
        call: { ...call, gasLimit },
        onChainAmount: amount,
        estimatedCostNative,
        batchWeight: gasLimit,
      },
    };
  }

  batchGroupKey({ asset, destination }: TransferItem): readonly string[] {
    return [asset, destination.toString('hex')];
  }

  async prepareTx(
    items: readonly EvmPreparedBalance[],
    context: EvmContext,
  ): Promise<PreparedTx> {
    const calls = items.map(({ call }) => call);
    const overhead = await this.estimateOverhead(calls, context.wallet);
    const gas = gasLimitOf(calls, overhead);
    const feeCap = gas * context.offer.maxFeePerGas;
    return {
      feeCap,
      sign: () =>
        this.signSweep({
          ...context.offer,
          nonce: context.nonce,
          gas,
          data: encodeBatch(calls),
          paymentIds: items.map(({ item: { idBytes } }) => encodeId(idBytes)),
        }),
    };
  }

  async broadcast(rawTx: Buffer, txHash: string): Promise<BroadcastOutcome> {
    const result = await this.chain.send(toHex(rawTx), txHash);
    if (result.reception === 'accepted') return { kind: 'accepted' };
    if (result.reception === 'unclear') return { kind: 'unclear', reason: result.reason };
    if (/already known/i.test(result.reason)) return { kind: 'accepted' };
    return {
      kind: 'refused',
      reason: result.reason,
      category: classifyEvmRefusal(result.reason),
    };
  }

  async getTransactionStatus(
    versions: readonly TrackedTx[],
    claimedBalances: readonly ItemRef[],
    wallet: string,
  ): Promise<TxStatus> {
    const signer = getAddress(wallet);
    const txNonce = BigInt(versions[0]?.nonce ?? 0);
    const finalNonce = await this.chain.readFinalNonce(signer);

    const receipt = await this.chain.findReceipt(versions.map(({ txHash }) => txHash));
    if (receipt !== null) {
      const mined = versions.find(({ txHash }) => txHash === receipt.transactionHash);
      if (mined === undefined) {
        throw new Error(`A node answered for ${receipt.transactionHash} unasked`);
      }
      if (receipt.status !== '0x1') {
        return {
          kind: 'mined',
          outcome: {
            txHash: receipt.transactionHash,
            succeeded: false,
            revertReason: 'The transaction was reverted',
          },
        };
      }
      const itemFailures =
        mined.purpose === 'cancel'
          ? []
          : listFailures(
              receipt.logs,
              { factory: this.factory, data: parseSweep(mined).data },
              claimedBalances,
            );
      return {
        kind: 'mined',
        outcome: {
          txHash: receipt.transactionHash,
          succeeded: true,
          itemFailures,
        },
      };
    }

    if (txNonce < finalNonce) {
      return { kind: 'expired', reason: 'Another transaction took its nonce' };
    }

    const nextNonce = await this.chain.readNextNonce(signer);
    if (nextNonce < txNonce) {
      return { kind: 'reorged', fromNonce: nextNonce };
    }

    return { kind: 'pending', shouldResend: txNonce === nextNonce };
  }

  async buildReplacement(
    versions: readonly TrackedTx[],
    paymentIds: readonly Buffer[],
    options: {
      readonly signer: string;
      readonly force: boolean;
      readonly bumpStep: number;
      readonly behindFeeCaps: bigint;
      readonly canSign?: () => boolean;
    },
  ): Promise<ReplacementOutcome> {
    const latest = versions.at(-1);
    if (latest === undefined || latest.broadcastAt === null) return { kind: 'keep_waiting' };

    const signer = getAddress(options.signer);
    const nonce = BigInt(latest.nonce ?? 0);
    const { data, gas, ...offer } = parseSweep(latest);
    const { funds, ...market } = await this.chain.readMarket(signer);
    if (options.canSign !== undefined && !options.canSign()) return { kind: 'keep_waiting' };

    const raised = raiseOffer(
      offer,
      market,
      {
        force: options.force,
        bumpStep: options.bumpStep,
      },
      this.maxFeePerGasCap,
    );
    if (raised === null) {
      const marketTooHigh = market.gasPrice > this.maxFeePerGasCap;
      if (options.force && !marketTooHigh) {
        return {
          kind: 'cannot_bump',
          reason: 'Raising the fee would exceed the maximum gas price cap',
          systemic: false,
        };
      }
      return { kind: 'keep_waiting' };
    }

    if (gas * raised.maxFeePerGas > funds - options.behindFeeCaps) {
      const error = cannotPay(signer);
      return {
        kind: 'cannot_bump',
        reason: error.message,
        systemic: true,
        error,
      };
    }

    try {
      const tx = await this.signSweep({
        ...raised,
        nonce,
        gas,
        data,
        paymentIds: paymentIds.map(encodeId),
        replaces: {
          ...offer,
          network: this.network,
          signerAddress: signer,
          nonce,
          gas,
          status: latest.status,
        },
      });
      return { kind: 'signed', tx };
    } catch (error) {
      if (error instanceof SigningPolicyError && error.code === 'daily_gas_cap_exceeded') {
        return { kind: 'cannot_bump', reason: error.message, systemic: true, error };
      }
      throw error;
    }
  }

  async buildCancel(
    versions: readonly TrackedTx[],
    options: {
      readonly signer: string;
      readonly bumpStep: number;
      readonly behindFeeCaps: bigint;
      readonly canSign?: () => boolean;
    },
  ): Promise<CancelOutcome> {
    const latest = versions.at(-1);
    if (latest === undefined) return { kind: 'cannot_cancel', reason: 'No transaction to cancel' };

    const signer = getAddress(options.signer);
    const nonce = BigInt(latest.nonce ?? 0);
    const { gas, ...offer } = parseSweep(latest);
    const { funds, ...market } = await this.chain.readMarket(signer);
    if (options.canSign !== undefined && !options.canSign()) {
      return { kind: 'cannot_cancel', reason: 'Sweeper is stopping' };
    }

    const cancelOffer = cancelOfferFor(offer, market, options.bumpStep, this.maxFeePerGasCap);
    if (cancelOffer === null) {
      return {
        kind: 'cannot_cancel',
        reason: 'Cancelling would exceed the maximum gas price cap',
      };
    }
    if (CANCEL_GAS * cancelOffer.maxFeePerGas > funds - options.behindFeeCaps) {
      return {
        kind: 'cannot_cancel',
        reason: `The wallet ${signer} cannot pay for the cancel transaction`,
      };
    }

    try {
      const { signerAddress, rawTxHex, txHash } = await this.options.signing.signCancel(
        eip155SigningDriver,
        {
          network: this.network,
          nonce,
          ...cancelOffer,
          replaces: {
            ...offer,
            network: this.network,
            signerAddress: signer,
            nonce,
            gas,
            status: latest.status,
          },
        },
      );
      return {
        kind: 'signed',
        tx: {
          signerAddress,
          nonce: nonce.toString(10),
          rawTx: Buffer.from(hexToBytes(rawTxHex)),
          txHash,
          feeCap: CANCEL_GAS * cancelOffer.maxFeePerGas,
        },
      };
    } catch (error) {
      if (error instanceof SigningPolicyError && error.code === 'daily_gas_cap_exceeded') {
        return { kind: 'cannot_cancel', reason: error.message };
      }
      throw error;
    }
  }

  private async readOpL1Fee(): Promise<bigint> {
    if (this.opL1Fee === undefined) return 0n;
    try {
      const dummyPayload = `0x${'00'.repeat(this.opL1Fee.dataBytes)}` as const;
      const data = encodeFunctionData({
        abi: OP_GAS_PRICE_ORACLE_ABI,
        functionName: 'getL1Fee',
        args: [dummyPayload],
      });
      const { l1Fee } = await this.chain.ask('simulation', {
        l1Fee: { method: 'eth_call', params: [{ to: this.opL1Fee.oracle, data }, 'latest'] },
      });
      return l1Fee.ok && l1Fee.result !== '0x' ? BigInt(l1Fee.result) : 0n;
    } catch {
      return 0n;
    }
  }

  private async estimateOverhead(
    calls: readonly BatchedSweepCall[],
    wallet: Address,
  ): Promise<bigint> {
    if (calls.length === 1) return 0n;
    const data = encodeRefusedBatch(calls);
    const { overhead } = await this.chain.ask('simulation', {
      overhead: estimateGas({ from: wallet, to: this.factory, data }),
    });
    return BigInt(resultOf(overhead));
  }

  private async signSweep(
    request: Omit<Eip155SweepRequest, 'network' | 'to' | 'value'>,
  ): Promise<SignedTx> {
    const { nonce, gas, maxFeePerGas } = request;
    const { signerAddress, rawTxHex, txHash } = await this.options.signing.signSweep(
      eip155SigningDriver,
      {
        ...request,
        network: this.network,
        to: this.factory,
        value: 0n,
      },
    );
    return {
      signerAddress,
      nonce: nonce.toString(10),
      rawTx: Buffer.from(hexToBytes(rawTxHex)),
      txHash,
      feeCap: gas * maxFeePerGas,
    };
  }
}

function classifyEvmRefusal(reason: string): RefusalCategory {
  if (/nonce too low|nonce has already been used|nonce expired/i.test(reason)) return 'nonce_stale';
  if (/nonce too high/i.test(reason)) return 'nonce_ahead';
  if (/insufficient funds|exceeds balance/i.test(reason)) return 'insufficient_funds';
  if (/replacement transaction underpriced|fee too low to replace|tx bumped/i.test(reason)) {
    return 'replacement_underpriced';
  }
  if (/invalid sender|invalid transaction v, r, s|rlp:|negative value/i.test(reason)) {
    return 'permanent';
  }
  return 'tx_rejected';
}

function paysInCoin({ assets: [asset] }: SweepCall): boolean {
  return asset === zeroAddress;
}

function readCode(contract: Address): Question {
  return { method: 'eth_getCode', params: [contract, 'latest'], mayBeEmpty: true };
}

function readAmount({ depositAddress }: TransferItem, call: SweepCall): Question {
  if (paysInCoin(call)) return { method: 'eth_getBalance', params: [depositAddress, 'latest'] };
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [depositAddress as Address],
  });
  return { method: 'eth_call', params: [{ to: call.assets[0], data }, 'latest'] };
}

function estimateSweep(call: SweepCall, wallet: Address, factory: Address): Question {
  return estimateGas({ from: wallet, to: factory, data: encodeSweep(call) });
}

function estimatePayout(
  { depositAddress: from, threshold: amount }: TransferItem,
  call: SweepCall,
): Question {
  const {
    destination,
    assets: [asset],
  } = call;
  const payout = paysInCoin(call)
    ? { from, to: destination, value: numberToHex(amount) }
    : {
        from,
        to: asset,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [destination, amount],
        }),
      };
  return estimateGas(payout);
}

function estimateGas(transaction: Readonly<Record<string, string>>): Question {
  return { method: 'eth_estimateGas', params: [transaction] };
}

function parseSweep({
  rawTx,
}: TrackedTx): Omit<Eip155SweepRequest, 'network' | 'to' | 'value' | 'nonce' | 'paymentIds' | 'replaces'> {
  const {
    data = '0x',
    gas = 0n,
    maxFeePerGas = 0n,
    maxPriorityFeePerGas = 0n,
  } = parseTransaction(toHex(rawTx) as `0x02${string}`);
  return { data, gas, maxFeePerGas, maxPriorityFeePerGas };
}
