import type { SuiDeniedTransaction, SuiMoveCall, SuiTransaction } from '@app/chain';
import { bcs } from '@mysten/sui/bcs';
import { deriveDynamicFieldID } from '@mysten/sui/utils';
import type { SchemeDeployment } from '@zkpay/registry';
import {
  deriveSuiDepositRaw,
  formatSuiAddress,
  normalizeSuiAddress,
  normalizeSuiCoinType,
  parseSuiAddress,
  parseSuiFeesCollectedEvent,
  parseSuiSweptEvent,
} from '@zkpay/chains/sui';

const SWEEP_FUNCTIONS = ['sweep_coins', 'sweep_balance'];
/** Move gives a struct without fields one that is `false`. */
const EMPTY_STRUCT = Uint8Array.of(0);

export interface SuiSweep {
  readonly eventIndex: number;
  readonly deposit: string;
  readonly coinType: string;
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
}

export interface SuiFeeCollection {
  readonly coinType: string;
  readonly amount: bigint;
}

interface Payout {
  readonly deposit: string;
  /** The issuer of the coin stops the payout by blocking one of them. */
  readonly parties: readonly string[];
}

export class SuiSweepReader {
  private readonly module: string;

  constructor({ packageId }: SchemeDeployment) {
    if (typeof packageId !== 'string') throw new Error('The Sui deployment names no package');
    this.module = `${normalizeSuiAddress(packageId)}::deposit`;
  }

  listSweeps({ events }: SuiTransaction): SuiSweep[] {
    return events.flatMap(({ type, contents }, eventIndex) => {
      if (normalizeSuiCoinType(type) !== `${this.module}::Swept`) return [];
      const { deposit, coinType, merchantAmount, feeAmount } = parseSuiSweptEvent(contents);
      return [
        {
          eventIndex,
          deposit,
          coinType: normalizeSuiCoinType(coinType),
          merchantAmount,
          feeAmount,
        },
      ];
    });
  }

  listFeeCollections({ events }: SuiTransaction): SuiFeeCollection[] {
    return events.flatMap(({ type, contents }) => {
      if (normalizeSuiCoinType(type) !== `${this.module}::FeesCollected`) return [];
      const { coinType, amount } = parseSuiFeesCollectedEvent(contents);
      return [{ coinType: normalizeSuiCoinType(coinType), amount }];
    });
  }

  /** Anybody can make a sweep fail in other ways, which says nothing about the money. */
  listRefusedDeposits({ coinType, deniedAddress, calls }: SuiDeniedTransaction): string[] {
    const deposits = calls.flatMap((call) => {
      const payout = this.readPayout(call, normalizeSuiCoinType(coinType));
      if (payout === null) return [];
      const isRefused =
        deniedAddress === undefined || payout.parties.includes(normalizeSuiAddress(deniedAddress));
      return isRefused ? [payout.deposit] : [];
    });
    return [...new Set(deposits)];
  }

  private readPayout(
    { target, typeArguments: [coinType = ''], inputs }: SuiMoveCall,
    wantedType: string,
  ): Payout | null {
    const isSweep = SWEEP_FUNCTIONS.some((name) => target === `${this.module}::${name}`);
    if (!isSweep || normalizeSuiCoinType(coinType) !== wantedType) return null;
    const registryId = inputs[0]?.objectId;
    const destination = inputs[2]?.pure;
    const digest = inputs[3]?.pure;
    if (registryId === undefined || destination?.length !== 32 || digest?.length !== 33) {
      return null;
    }
    const deposit = formatSuiAddress(
      deriveSuiDepositRaw(
        parseSuiAddress(registryId),
        destination,
        bcs.byteVector().parse(digest),
      ),
    );
    const fees = deriveDynamicFieldID(
      registryId,
      `${this.module}::FeesKey<${wantedType}>`,
      EMPTY_STRUCT,
    );
    const registry = normalizeSuiAddress(registryId);
    return { deposit, parties: [deposit, formatSuiAddress(destination), registry, fees] };
  }
}
