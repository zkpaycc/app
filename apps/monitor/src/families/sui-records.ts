import type { SuiCheckpoint, SuiTransaction } from '@app/chain';
import { isDeployed, type RegistryClient } from '@zkpay/registry';
import { normalizeSuiAddress } from '@zkpay/sdk/sui';
import {
  buildSuiBalanceSource,
  buildSuiEventSource,
  buildSuiFailedSweepSource,
  type CandidateTransfer,
  type PaymentLookup,
  type ScannedBlock,
  type SweepFact,
  type WatchedPayment,
} from './adapter.js';
import { encodeSuiCoinCaip19, toFullCoinType } from './sui-coin-type.js';
import { SuiSweepReader, type SuiSweep } from './sui-sweeps.js';

interface DepositRecord {
  readonly tx: Pick<SuiTransaction, 'digest' | 'sender'>;
  readonly deposit: string;
  readonly coinType: string;
}

type Credit = DepositRecord & { readonly amount: bigint };
type Sweep = DepositRecord & SuiSweep;
type WithPayment<T> = T & { readonly payment: WatchedPayment };

/** Finds the credits and sweeps of our deposits in a checkpoint. */
export class SuiRecordReader {
  private readonly sweepReader: SuiSweepReader | undefined;

  constructor(
    private readonly network: string,
    registry: RegistryClient,
  ) {
    const deployment = registry.getSchemeDeployment(network, 'sui/1');
    if (deployment !== undefined && isDeployed(deployment)) {
      this.sweepReader = new SuiSweepReader(deployment);
    }
  }

  async read(
    { successful, denied, ...checkpoint }: SuiCheckpoint,
    payments: PaymentLookup,
  ): Promise<ScannedBlock> {
    const moves = successful.map((tx) => {
      const sweeps = this.listSweeps(tx);
      return { sweeps, credits: listCredits(tx, sweeps) };
    });
    const sweeps = moves.flatMap((move) => move.sweeps);
    const credits = moves.flatMap((move) => move.credits);
    const refusals = denied.flatMap((tx) =>
      (this.sweepReader?.listRefusedDeposits(tx) ?? []).map((deposit) => ({
        tx,
        deposit,
        coinType: toFullCoinType(tx.coinType),
      })),
    );
    const watched = await payments.byAddress(
      [...credits, ...sweeps, ...refusals].map(({ deposit }) => deposit),
    );
    const ofPayments = <T extends DepositRecord>(records: readonly T[]): WithPayment<T>[] =>
      records.flatMap((record) => {
        const payment = watched.get(record.deposit);
        return payment === undefined ? [] : [{ ...record, payment }];
      });
    return {
      header: {
        number: checkpoint.sequenceNumber,
        hash: checkpoint.digest,
        parentHash: checkpoint.previousDigest,
        parentNumber: checkpoint.sequenceNumber - 1n,
        time: checkpoint.time,
      },
      candidates: ofPayments(credits).map((credit) => this.toCandidate(credit)),
      sweepFacts: [
        ...ofPayments(sweeps).map((sweep) => this.toSweptFact(sweep)),
        ...ofPayments(refusals).map((refusal) => this.toDeferredFact(refusal)),
      ],
    };
  }

  private listSweeps(tx: SuiTransaction): Sweep[] {
    const sweeps = this.sweepReader?.listSweeps(tx) ?? [];
    return sweeps.map((sweep) => ({ ...sweep, tx }));
  }

  private toCandidate({ tx, payment, coinType, amount }: WithPayment<Credit>): CandidateTransfer {
    return {
      txHash: tx.digest,
      source: buildSuiBalanceSource(payment.address, coinType),
      payment,
      from: `${this.network}:${normalizeSuiAddress(tx.sender)}`,
      asset: encodeSuiCoinCaip19(this.network, coinType),
      amount,
      method: 'bal',
    };
  }

  private toSweptFact(sweep: WithPayment<Sweep>): SweepFact {
    const { eventIndex, merchantAmount, feeAmount } = sweep;
    return {
      ...this.commonFact(sweep),
      source: buildSuiEventSource(eventIndex),
      kind: 'swept',
      merchantAmount,
      feeAmount,
      feeTo: feeAmount > 0n ? 'treasury' : 'destination',
    };
  }

  private toDeferredFact(refusal: WithPayment<DepositRecord>): SweepFact {
    return {
      ...this.commonFact(refusal),
      source: buildSuiFailedSweepSource(refusal.payment.address, refusal.coinType),
      kind: 'deferred',
      merchantAmount: 0n,
      feeAmount: 0n,
    };
  }

  private commonFact({
    tx,
    payment,
    coinType,
  }: WithPayment<DepositRecord>): Pick<SweepFact, 'txHash' | 'payment' | 'asset' | 'sweptBy'> {
    return {
      txHash: tx.digest,
      payment,
      asset: encodeSuiCoinCaip19(this.network, coinType),
      sweptBy: normalizeSuiAddress(tx.sender),
    };
  }
}

/**
 * A deposit gained what its balance grew by plus what the transaction swept out of it. When both are
 * the same, the chain reports no change at all.
 */
function listCredits(tx: SuiTransaction, sweeps: readonly Sweep[]): Credit[] {
  const changes = [
    ...tx.balanceChanges.map(({ address, coinType, amount }) => ({
      deposit: normalizeSuiAddress(address),
      coinType: toFullCoinType(coinType),
      amount,
    })),
    ...sweeps.map(({ deposit, coinType, merchantAmount, feeAmount }) => ({
      deposit,
      coinType,
      amount: merchantAmount + feeAmount,
    })),
  ];
  const gains = new Map<string, Credit>();
  for (const { deposit, coinType, amount } of changes) {
    const key = `${deposit} ${coinType}`;
    const gained = gains.get(key)?.amount ?? 0n;
    gains.set(key, { tx, deposit, coinType, amount: gained + amount });
  }
  return [...gains.values()].filter(({ amount }) => amount > 0n);
}
