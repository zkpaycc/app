export const PROTOCOL_FEE_BPS = 50n;
const BPS_DENOMINATOR = 10_000n;

export interface ProtocolFeeSplit {
  readonly merchant: bigint;
  readonly fee: bigint;
}

/**
 * The 0.5% protocol fee shared by every scheme, rounded up. Amounts of 0 or 1 stay in the deposit
 * because nothing would remain for the merchant.
 */
export function splitProtocolFee(amount: bigint): ProtocolFeeSplit {
  if (amount < 0n) throw new RangeError('Amount must be non-negative');
  if (amount <= 1n) return { merchant: 0n, fee: 0n };
  const fee = (amount * PROTOCOL_FEE_BPS + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
  return { merchant: amount - fee, fee };
}
