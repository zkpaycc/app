import type { SuiDeniedTransaction, SuiMoveCall, SuiTransaction } from '@app/chain';
import { bcs } from '@mysten/sui/bcs';
import type { SchemeDeployment } from '@zkpay/registry';
import {
  deriveSuiDepositRaw,
  formatSuiAddress,
  normalizeSuiAddress,
  parseSuiAddress,
} from '@zkpay/sdk/sui';
import { toFullCoinType } from './sui-coin-type.js';

export const SweptEvent = bcs.struct('Swept', {
  registry: bcs.Address,
  deposit: bcs.Address,
  destination: bcs.Address,
  digest: bcs.byteVector(),
  coinType: bcs.string(),
  merchantAmount: bcs.u64(),
  feeAmount: bcs.u64(),
});

/** Where each function takes the destination. The digest comes next, and the registry first. */
const DESTINATION_POSITIONS = { sweep_coins: 2, sweep_balance: 3 };

export interface SuiSweep {
  readonly eventIndex: number;
  readonly deposit: string;
  readonly coinType: string;
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
}

interface Payout {
  readonly deposit: string;
  readonly destination: string;
}

export class SuiSweepReader {
  private readonly module: string;
  private readonly treasury: string;

  constructor({ packageId, treasury }: SchemeDeployment) {
    if (typeof packageId !== 'string') throw new Error('The Sui deployment names no package');
    this.module = `${normalizeSuiAddress(packageId)}::deposit`;
    this.treasury = normalizeSuiAddress(treasury);
  }

  listSweeps({ events }: SuiTransaction): SuiSweep[] {
    return events.flatMap(({ type, contents }, eventIndex) => {
      if (type !== `${this.module}::Swept`) return [];
      const { deposit, coinType, merchantAmount, feeAmount } = SweptEvent.parse(contents);
      return [
        {
          eventIndex,
          deposit,
          coinType: toFullCoinType(coinType),
          merchantAmount: BigInt(merchantAmount),
          feeAmount: BigInt(feeAmount),
        },
      ];
    });
  }

  /**
   * The deposits that could not pay out because the issuer blocks the coin, or somebody who takes
   * part. Anybody can make a sweep fail in other ways, which says nothing about the money.
   */
  listRefusedDeposits({ coinType, deniedAddress, calls }: SuiDeniedTransaction): string[] {
    const deposits = calls.flatMap((call) => {
      const payout = this.readPayout(call, toFullCoinType(coinType));
      if (payout === null) return [];
      const { deposit, destination } = payout;
      const isRefused =
        deniedAddress === undefined ||
        [deposit, destination, this.treasury].includes(normalizeSuiAddress(deniedAddress));
      return isRefused ? [deposit] : [];
    });
    return [...new Set(deposits)];
  }

  /** `null` when the call is no sweep of the coin, or takes what another call returned. */
  private readPayout(
    { target, typeArguments: [coinType = ''], inputs }: SuiMoveCall,
    wantedType: string,
  ): Payout | null {
    const sweep = Object.entries(DESTINATION_POSITIONS).find(
      ([name]) => target === `${this.module}::${name}`,
    );
    if (sweep === undefined || toFullCoinType(coinType) !== wantedType) return null;
    const [, position] = sweep;
    const registryId = inputs[0]?.objectId;
    const destination = inputs[position]?.pure;
    const digest = inputs[position + 1]?.pure;
    if (registryId === undefined || destination?.length !== 32 || digest?.length !== 33) {
      return null;
    }
    const deposit = deriveSuiDepositRaw(
      parseSuiAddress(registryId),
      destination,
      bcs.byteVector().parse(digest),
    );
    return { deposit: formatSuiAddress(deposit), destination: formatSuiAddress(destination) };
  }
}
