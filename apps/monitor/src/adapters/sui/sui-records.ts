import { createHash } from 'node:crypto';
import type { SuiCheckpoint, SuiExecutions, SuiTransaction } from '@app/chain';
import { isDeployed, type RegistryClient } from '@zkpay/registry';
import { normalizeSuiAddress, normalizeSuiCoinType } from '@zkpay/chains/sui';
import type {
  BlockData,
  BlockMoves,
  BlockSettlement,
  BlockTransfer,
  FeeCollection,
} from '../../core/adapter.js';
import { encodeSuiCoinCaip19 } from './sui-coin-type.js';
import { SuiSweepReader, type SuiSweep } from './sui-sweeps.js';

interface DepositRecord {
  readonly tx: Pick<SuiTransaction, 'digest' | 'sender'>;
  readonly deposit: string;
  readonly coinType: string;
}

type Credit = DepositRecord & { readonly amount: bigint };
type Sweep = DepositRecord & SuiSweep;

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

  read(checkpoint: SuiCheckpoint): BlockData {
    return {
      header: {
        number: checkpoint.sequenceNumber,
        hash: checkpoint.digest,
        parentHash: checkpoint.previousDigest,
        parentNumber: checkpoint.sequenceNumber - 1n,
        time: checkpoint.time,
      },
      providerName: checkpoint.providerName,
      ...this.readMoves(checkpoint),
      feeCollections: checkpoint.successful.flatMap((tx) => this.listFeeCollections(tx)),
    };
  }

  readMoves({ successful, denied }: SuiExecutions): BlockMoves {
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
        coinType: normalizeSuiCoinType(tx.coinType),
      })),
    );
    return {
      transfers: credits.map((credit) => this.toTransfer(credit)),
      settlements: [
        ...sweeps.map((sweep) => this.toSettled(sweep)),
        ...refusals.map((refusal) => this.toDeferred(refusal)),
      ],
    };
  }

  private listSweeps(tx: SuiTransaction): Sweep[] {
    const sweeps = this.sweepReader?.listSweeps(tx) ?? [];
    return sweeps.map((sweep) => ({ ...sweep, tx }));
  }

  private listFeeCollections(tx: SuiTransaction): FeeCollection[] {
    const collections = this.sweepReader?.listFeeCollections(tx) ?? [];
    return collections.map(({ coinType, amount }) => ({
      txHash: tx.digest,
      asset: encodeSuiCoinCaip19(this.network, coinType),
      amount,
      collectedBy: normalizeSuiAddress(tx.sender),
    }));
  }

  private toTransfer({ tx, deposit, coinType, amount }: Credit): BlockTransfer {
    return {
      txHash: tx.digest,
      source: buildSuiBalanceSource(deposit, coinType),
      to: deposit,
      from: `${this.network}:${normalizeSuiAddress(tx.sender)}`,
      asset: encodeSuiCoinCaip19(this.network, coinType),
      amount,
    };
  }

  private toSettled(sweep: Sweep): BlockSettlement {
    const { eventIndex, merchantAmount, feeAmount } = sweep;
    return {
      ...this.commonSettlement(sweep),
      source: buildSuiEventSource(eventIndex),
      kind: 'settled',
      payoutAmount: merchantAmount,
      feeAmount,
    };
  }

  private toDeferred(refusal: DepositRecord): BlockSettlement {
    return {
      ...this.commonSettlement(refusal),
      source: buildSuiFailedSweepSource(refusal.deposit, refusal.coinType),
      kind: 'deferred',
      payoutAmount: 0n,
      feeAmount: 0n,
    };
  }

  private commonSettlement({
    tx,
    deposit,
    coinType,
  }: DepositRecord): Pick<BlockSettlement, 'txHash' | 'address' | 'asset' | 'executor'> {
    return {
      txHash: tx.digest,
      address: deposit,
      asset: encodeSuiCoinCaip19(this.network, coinType),
      executor: `${this.network}:${normalizeSuiAddress(tx.sender)}`,
    };
  }
}

/** When a transaction sweeps out as much as came in, the chain reports no balance change at all. */
function listCredits(tx: SuiTransaction, sweeps: readonly Sweep[]): Credit[] {
  const changes = [
    ...tx.balanceChanges.map(({ address, coinType, amount }) => ({
      deposit: normalizeSuiAddress(address),
      coinType: normalizeSuiCoinType(coinType),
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

// Stored as part of a transfer's identity, so the format of these keys must never change.

function buildSuiBalanceSource(address: string, coinType: string): string {
  return `bal:${address.toLowerCase()}:${hashOf(coinType)}`;
}

function buildSuiEventSource(eventIndex: number): string {
  return `event:${String(eventIndex)}`;
}

function buildSuiFailedSweepSource(address: string, coinType: string): string {
  return `failed:${address.toLowerCase()}:${hashOf(coinType)}`;
}

function hashOf(coinType: string): string {
  return createHash('sha256').update(coinType).digest('hex');
}
