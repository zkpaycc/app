import { HIGHEST_FEE_PER_GAS } from '@app/signing';

const GWEI = 1_000_000_000n;
const LOWEST_TIP = GWEI / 1_000n;
const HIGHEST_TIP = 50n * GWEI;

/** Escalating replacement multipliers (+13% -> +25% -> +50% -> +100%) on repeated refusals. */
const BUMP_MULTIPLIERS: readonly bigint[] = [113n, 125n, 150n, 200n];

export interface GasMarket {
  /** Includes the tip. */
  readonly gasPrice: bigint;
  readonly tip: bigint;
}

export interface GasOffer {
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface RaiseOfferOptions {
  /** Forces a fee bump for stale unmined transactions even when `offer >= market`. */
  readonly force?: boolean;
  /** Number of previously refused replacement attempts for this nonce (escalates bump step). */
  readonly bumpStep?: number;
}

/** The gas price can double before the offer falls short. */
export function offerFor({ gasPrice, tip }: GasMarket): GasOffer {
  if (gasPrice > HIGHEST_FEE_PER_GAS) {
    throw new Error(`Gas costs ${gasPrice.toString(10)} wei, which is more than we pay`);
  }
  const maxPriorityFeePerGas = highest(LOWEST_TIP, lowest(tip, HIGHEST_TIP));
  return {
    maxPriorityFeePerGas,
    maxFeePerGas: lowest(2n * gasPrice + maxPriorityFeePerGas, HIGHEST_FEE_PER_GAS),
  };
}

/** `null` leaves the transaction as it is (or signals that raising would exceed `HIGHEST_FEE_PER_GAS`). */
export function raiseOffer(
  offer: GasOffer,
  market: GasMarket,
  { force = false, bumpStep = 0 }: RaiseOfferOptions = {},
): GasOffer | null {
  const isEnough =
    offer.maxFeePerGas >= market.gasPrice &&
    offer.maxPriorityFeePerGas >= lowest(market.tip, HIGHEST_TIP);
  if ((!force && isEnough) || market.gasPrice > HIGHEST_FEE_PER_GAS) return null;

  const wanted = offerFor(market);
  const multiplier = multiplierFor(bumpStep);
  const maxFeePerGas = highest(wanted.maxFeePerGas, scaled(offer.maxFeePerGas, multiplier));
  if (maxFeePerGas > HIGHEST_FEE_PER_GAS) return null;

  const maxPriorityFeePerGas = lowest(
    highest(wanted.maxPriorityFeePerGas, scaled(offer.maxPriorityFeePerGas, multiplier)),
    maxFeePerGas,
  );
  return { maxFeePerGas, maxPriorityFeePerGas };
}

/** Computes a valid >= 12.5% fee bump for a 21k-gas self-cancel replacement, bounded by `HIGHEST_FEE_PER_GAS`. */
export function cancelOfferFor(
  offer: GasOffer,
  market: GasMarket,
  bumpStep = 0,
): GasOffer | null {
  const multiplier = multiplierFor(bumpStep);
  const minFee = scaled(offer.maxFeePerGas, multiplier);
  const minTip = scaled(offer.maxPriorityFeePerGas, multiplier);
  if (minFee > HIGHEST_FEE_PER_GAS || minTip > HIGHEST_FEE_PER_GAS) return null;

  const marketFee = market.gasPrice <= HIGHEST_FEE_PER_GAS ? offerFor(market) : null;
  const maxFeePerGas = lowest(
    highest(marketFee?.maxFeePerGas ?? 0n, minFee),
    HIGHEST_FEE_PER_GAS,
  );
  const maxPriorityFeePerGas = lowest(
    highest(marketFee?.maxPriorityFeePerGas ?? LOWEST_TIP, minTip),
    maxFeePerGas,
  );
  if (maxPriorityFeePerGas < minTip) return null;
  return { maxFeePerGas, maxPriorityFeePerGas };
}

function multiplierFor(bumpStep: number): bigint {
  const clamped = Math.max(0, Math.min(bumpStep, BUMP_MULTIPLIERS.length - 1));
  return BUMP_MULTIPLIERS[clamped] ?? 113n;
}

function scaled(price: bigint, multiplier: bigint): bigint {
  return (price * multiplier + 99n) / 100n;
}

function highest(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function lowest(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
