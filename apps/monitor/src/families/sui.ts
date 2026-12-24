import {
  SuiGrpcPoolClient,
  type RpcProviderPool,
  type SuiCheckpointClient,
  type SuiNormalizedCheckpoint,
  type SuiNormalizedEvent,
  type SuiNormalizedTransaction,
} from '@app/chain';
import { normalizeSuiAddress } from '@zkpay/family-sui';
import type { RegistryClient } from '@zkpay/registry';
import {
  buildSuiBalanceSource,
  buildSuiEventSource,
  buildSuiFailedSweepSource,
  type BlockStream,
  type CandidateTransfer,
  type FamilyAdapter,
  type PaymentLookup,
  type ScannedBlock,
  type SweepFact,
  type WatchedPayment,
} from './adapter.js';

const NATIVE_COIN_TYPE = '0x2::sui::SUI';
const NORMALIZED_NATIVE_COIN_TYPE = `${normalizeSuiAddress('0x2')}::sui::SUI`;
const SWEEP_FUNCTIONS = new Set(['sweep_coins', 'sweep_balance']);

interface Credit {
  readonly tx: SuiNormalizedTransaction;
  readonly address: string;
  readonly coinType: string;
  readonly amount: bigint;
}

interface SweptEvent {
  readonly tx: SuiNormalizedTransaction;
  readonly index: number;
  readonly deposit: string;
  readonly coinType: string;
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
}

interface FailedSweep {
  readonly tx: SuiNormalizedTransaction;
  readonly digest: string;
  readonly coinType: string;
}

export interface SuiMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly grpcClient?: SuiCheckpointClient;
}

/** Follows Sui checkpoints, which are final as soon as they exist. */
export class SuiMonitorAdapter implements FamilyAdapter {
  readonly family = 'sui';
  readonly network: string;

  private readonly client: SuiCheckpointClient;
  private readonly packageId: string | null;

  constructor({ network, pool, registry, grpcClient }: SuiMonitorAdapterOptions) {
    this.network = network;
    this.client = grpcClient ?? new SuiGrpcPoolClient(pool);
    const packageId: unknown = registry.getSchemeDeployment(network, 'sui/1')?.['packageId'];
    this.packageId =
      typeof packageId === 'string' && packageId.startsWith('0x')
        ? normalizeSuiAddress(packageId)
        : null;
  }

  tip(atLeast: bigint): Promise<bigint> {
    return this.client.getLatestCheckpointHeight(atLeast);
  }

  finalHeight(atLeast: bigint): Promise<bigint> {
    return this.tip(atLeast);
  }

  async finalBlockHash(height: bigint): Promise<string> {
    return (await this.getCheckpoint(height)).digest;
  }

  async readBlock(height: bigint, payments: PaymentLookup): Promise<ScannedBlock> {
    return this.scan(await this.getCheckpoint(height), payments);
  }

  async streamBlocks({ signal, payments, onBlock }: BlockStream): Promise<void> {
    await this.client.subscribeCheckpoints?.(signal, async (checkpoint) => {
      await onBlock(await this.scan(checkpoint, payments));
    });
  }

  close(): void {
    this.client.close?.();
  }

  private async getCheckpoint(height: bigint): Promise<SuiNormalizedCheckpoint> {
    const checkpoint = await this.client.getCheckpoint(height);
    if (checkpoint === null) throw new Error(`No node has Sui checkpoint ${height.toString(10)}`);
    return checkpoint;
  }

  private async scan(
    checkpoint: SuiNormalizedCheckpoint,
    payments: PaymentLookup,
  ): Promise<ScannedBlock> {
    const successful = checkpoint.transactions.filter(({ succeeded }) => succeeded);
    const failed = checkpoint.transactions.filter(({ succeeded }) => !succeeded);
    const credits = successful.flatMap(listCredits);
    const swept = successful.flatMap((tx) => this.listSweptEvents(tx));
    const failedSweeps = failed.flatMap((tx) => this.listFailedSweeps(tx));

    const [byAddress, byDigest] = await Promise.all([
      payments.byAddress([
        ...credits.map(({ address }) => address),
        ...swept.map(({ deposit }) => deposit),
      ]),
      payments.byDigest(failedSweeps.map(({ digest }) => digest)),
    ]);
    return {
      header: {
        number: checkpoint.sequenceNumber,
        hash: checkpoint.digest,
        parentHash: checkpoint.previousDigest,
        parentNumber: checkpoint.sequenceNumber - 1n,
        time: checkpoint.time,
      },
      candidates: credits.flatMap((credit) => {
        const payment = byAddress.get(credit.address);
        return payment === undefined ? [] : [this.toCandidate(credit, payment)];
      }),
      sweepFacts: [
        ...swept.flatMap((event) => {
          const payment = byAddress.get(event.deposit);
          return payment === undefined ? [] : [this.toSweptFact(event, payment)];
        }),
        ...failedSweeps.flatMap((sweep) => {
          const payment = byDigest.get(sweep.digest);
          return payment === undefined ? [] : [this.toDeferredFact(sweep, payment)];
        }),
      ],
    };
  }

  private toCandidate({ tx, coinType, amount }: Credit, payment: WatchedPayment): CandidateTransfer {
    return {
      txHash: tx.digest,
      source: buildSuiBalanceSource(payment.address, coinType),
      payment,
      ...(tx.sender !== undefined
        ? { from: `${this.network}:${normalizeSuiAddress(tx.sender)}` }
        : {}),
      asset: encodeSuiCoinCaip19(this.network, coinType),
      amount,
      internal: tx.events.some((event) => this.isSwept(event)),
      method: 'bal',
    };
  }

  private toSweptFact(event: SweptEvent, payment: WatchedPayment): SweepFact {
    const { tx, index, coinType, merchantAmount, feeAmount } = event;
    return {
      ...this.commonFact(tx, coinType, payment),
      source: buildSuiEventSource(index),
      kind: 'swept',
      merchantAmount,
      feeAmount,
      feeTo: feeAmount > 0n ? 'treasury' : 'destination',
    };
  }

  private toDeferredFact({ tx, coinType }: FailedSweep, payment: WatchedPayment): SweepFact {
    return {
      ...this.commonFact(tx, coinType, payment),
      source: buildSuiFailedSweepSource(payment.address, coinType),
      kind: 'deferred',
      merchantAmount: 0n,
      feeAmount: 0n,
    };
  }

  private commonFact(
    { digest, sender }: SuiNormalizedTransaction,
    coinType: string,
    payment: WatchedPayment,
  ): Pick<SweepFact, 'txHash' | 'payment' | 'asset' | 'sweptBy'> {
    return {
      txHash: digest,
      payment,
      asset: encodeSuiCoinCaip19(this.network, coinType),
      ...(sender !== undefined ? { sweptBy: normalizeSuiAddress(sender) } : {}),
    };
  }

  private isSwept({ eventType }: SuiNormalizedEvent): boolean {
    return (
      this.packageId !== null &&
      eventType.toLowerCase().startsWith(`${this.packageId}::deposit::swept`)
    );
  }

  private listSweptEvents(tx: SuiNormalizedTransaction): SweptEvent[] {
    return tx.events.flatMap((event, index) => {
      const { deposit, coin_type: coinType, ...amounts } = event.parsedJson ?? {};
      if (!this.isSwept(event) || typeof deposit !== 'string') return [];
      return [
        {
          tx,
          index,
          deposit: normalizeSuiAddress(deposit),
          coinType: typeof coinType === 'string' ? coinType : NATIVE_COIN_TYPE,
          merchantAmount: toAmount(amounts['merchant_amount']),
          feeAmount: toAmount(amounts['fee_amount']),
        },
      ];
    });
  }

  /** Lists each asset once, whose payout the chain refused. */
  private listFailedSweeps(tx: SuiNormalizedTransaction): FailedSweep[] {
    if (this.packageId === null || isFundsMovedError(tx.errorMessage)) return [];
    const sweeps = new Map<string, FailedSweep>();
    for (const call of tx.failedMoveCalls ?? []) {
      const { module, functionName, digestHex, coinType = NATIVE_COIN_TYPE } = call;
      const isSweep =
        module === 'deposit' &&
        SWEEP_FUNCTIONS.has(functionName) &&
        normalizeSuiAddress(call.packageId) === this.packageId;
      if (!isSweep || digestHex === undefined) continue;
      const digest = digestHex.toLowerCase();
      const key = `${digest} ${normalizeSuiMoveType(coinType)}`;
      if (!sweeps.has(key)) sweeps.set(key, { tx, digest, coinType });
    }
    return [...sweeps.values()];
  }
}

/** Balance changes cover coin objects and address balances alike. */
function listCredits(tx: SuiNormalizedTransaction): Credit[] {
  return tx.balanceChanges
    .map(({ address, coinType, amount }) => ({ tx, address, coinType, amount: BigInt(amount) }))
    .filter(({ amount }) => amount > 0n)
    .map((credit) => ({ ...credit, address: normalizeSuiAddress(credit.address) }));
}

/** The funds were gone when the sweep ran, so nothing is held back. */
function isFundsMovedError(message = ''): boolean {
  return (
    message.includes('MoveAbort') &&
    (message.includes('funds_accumulator') || message.includes(', 5)'))
  );
}

function toAmount(value: unknown): bigint {
  return typeof value === 'string' || typeof value === 'number' ? BigInt(value) : 0n;
}

/** Writes every address in a Move type in full, nested ones included, as the SDK does. */
function normalizeSuiMoveType(coinType: string): string {
  const compact = coinType.trim().replace(/\s*([<>,])\s*/g, '$1');
  return compact.replace(
    /(^|[<,])(?:0x)?([0-9a-fA-F]{1,64})(?=::)/g,
    (_match, separator: string, hex: string) => `${separator}${normalizeSuiAddress(`0x${hex}`)}`,
  );
}

export function encodeSuiCoinCaip19(network: string, coinType: string): string {
  const normalized = normalizeSuiMoveType(coinType);
  return normalized === NORMALIZED_NATIVE_COIN_TYPE
    ? `${network}/slip44:784`
    : `${network}/coin:${encodeURIComponent(normalized)}`;
}
