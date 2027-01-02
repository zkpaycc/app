import { HIGHEST_FEE_PER_GAS } from '@app/signing';

const GWEI = 1_000_000_000n;
const LOWEST_TIP = GWEI / 1_000n;
const HIGHEST_TIP = 50n * GWEI;

/** In percent of the last offer. The signer refuses a replacement that offers less than 112.5%. */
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
  readonly force?: boolean;
  readonly bumpStep?: number;
}

export function offerFor({ gasPrice, tip }: GasMarket, maxFeePerGasCap = HIGHEST_FEE_PER_GAS): GasOffer {
  if (gasPrice > maxFeePerGasCap) {
    throw new Error(`Gas costs ${gasPrice.toString(10)} wei, which is more than we pay`);
  }
  const maxPriorityFeePerGas = highest(LOWEST_TIP, lowest(tip, HIGHEST_TIP));
  return {
    maxPriorityFeePerGas,
    maxFeePerGas: lowest(2n * gasPrice + maxPriorityFeePerGas, maxFeePerGasCap),
  };
}

export function raiseOffer(
  offer: GasOffer,
  market: GasMarket,
  { force = false, bumpStep = 0 }: RaiseOfferOptions = {},
  maxFeePerGasCap = HIGHEST_FEE_PER_GAS,
): GasOffer | null {
  const isEnough =
    offer.maxFeePerGas >= market.gasPrice &&
    offer.maxPriorityFeePerGas >= lowest(market.tip, HIGHEST_TIP);
  if ((!force && isEnough) || market.gasPrice > maxFeePerGasCap) return null;

  const wanted = offerFor(market, maxFeePerGasCap);
  const multiplier = multiplierFor(bumpStep);
  const maxFeePerGas = highest(wanted.maxFeePerGas, scaled(offer.maxFeePerGas, multiplier));
  if (maxFeePerGas > maxFeePerGasCap) return null;

  const maxPriorityFeePerGas = lowest(
    highest(wanted.maxPriorityFeePerGas, scaled(offer.maxPriorityFeePerGas, multiplier)),
    maxFeePerGas,
  );
  return { maxFeePerGas, maxPriorityFeePerGas };
}

export function cancelOfferFor(
  offer: GasOffer,
  market: GasMarket,
  bumpStep = 0,
  maxFeePerGasCap = HIGHEST_FEE_PER_GAS,
): GasOffer | null {
  const multiplier = multiplierFor(bumpStep);
  const minFee = scaled(offer.maxFeePerGas, multiplier);
  const minTip = scaled(offer.maxPriorityFeePerGas, multiplier);
  if (minFee > maxFeePerGasCap || minTip > maxFeePerGasCap) return null;

  const marketFee = market.gasPrice <= maxFeePerGasCap ? offerFor(market, maxFeePerGasCap) : null;
  const maxFeePerGas = lowest(
    highest(marketFee?.maxFeePerGas ?? 0n, minFee),
    maxFeePerGasCap,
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
