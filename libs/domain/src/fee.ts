export const PROTOCOL_FEE_BPS = 50n;
const BPS_DENOMINATOR = 10_000n;

export interface ProtocolFeeSplit {
  readonly merchant: bigint;
  readonly fee: bigint;
}

/** As in every contract, the fee is rounded up, and 0 or 1 stays in the deposit. */
export function splitProtocolFee(amount: bigint): ProtocolFeeSplit {
  if (amount < 0n) throw new RangeError('Amount must be non-negative');
  if (amount <= 1n) return { merchant: 0n, fee: 0n };
  const fee = (amount * PROTOCOL_FEE_BPS + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
  return { merchant: amount - fee, fee };
}
