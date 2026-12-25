import { HIGHEST_FEE_PER_GAS } from '@app/signing';

const GWEI = 1_000_000_000n;
const LOWEST_TIP = GWEI / 1_000n;
const HIGHEST_TIP = 50n * GWEI;

export interface GasMarket {
  /** Includes the tip. */
  readonly gasPrice: bigint;
  readonly tip: bigint;
}

export interface GasOffer {
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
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

/** `null` leaves the transaction as it is. */
export function raiseOffer(offer: GasOffer, market: GasMarket): GasOffer | null {
  const isEnough =
    offer.maxFeePerGas >= market.gasPrice &&
    offer.maxPriorityFeePerGas >= lowest(market.tip, HIGHEST_TIP);
  if (isEnough || market.gasPrice > HIGHEST_FEE_PER_GAS) return null;
  const wanted = offerFor(market);
  const maxFeePerGas = highest(wanted.maxFeePerGas, replacing(offer.maxFeePerGas));
  if (maxFeePerGas > HIGHEST_FEE_PER_GAS) return null;
  return {
    maxFeePerGas,
    maxPriorityFeePerGas: highest(
      wanted.maxPriorityFeePerGas,
      replacing(offer.maxPriorityFeePerGas),
    ),
  };
}

/** Nodes take a replacement only when it offers an eighth more. */
function replacing(price: bigint): bigint {
  return (price * 113n + 99n) / 100n;
}

function highest(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function lowest(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
