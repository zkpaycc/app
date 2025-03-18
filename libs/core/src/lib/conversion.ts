import { ethers } from 'ethers';

export const fromBaseUnits = (
  amount: string | number | bigint,
  decimals: number
): string => {
  try {
    if (amount === null || amount === undefined) {
      throw new Error('Amount cannot be null or undefined');
    }
    if (!Number.isInteger(decimals) || decimals < 0) {
      throw new Error('Decimals must be a non-negative integer');
    }

    const amountBigInt = BigInt(amount);
    if (amountBigInt < 0) {
      throw new Error('Amount cannot be negative');
    }

    return ethers.formatUnits(amountBigInt, decimals);
  } catch (error) {
    throw new Error(`Failed to convert base units: ${(error as any).message}`);
  }
};
