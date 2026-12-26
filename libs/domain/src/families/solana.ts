import type { SolanaReader } from '@zkpay/core';
import {
  TOKEN_2022_PROGRAM_ID,
  computeFreshDestinationMinimum,
  formatSolanaAddress,
  parseSolanaAddress,
  solanaAdapter,
} from '@zkpay/sdk/solana';
import type { BackendFamilySpec } from './contract.js';

const RENT_ACCOUNT = 'SysvarRent111111111111111111111111111111111';
const EMPTY_ACCOUNT_BYTES = 128;

export const solanaFamilySpec: BackendFamilySpec = {
  family: 'solana',
  sdkAdapter: solanaAdapter,
  depositByteLength: 32,
  addressCaseInsensitive: false,
  txHashCaseInsensitive: false,
  capabilities: {
    sharedWatchSetAcrossNetworks: false,
  },

  canonicalAccountAddress(input: string): string {
    const raw = parseSolanaAddress(input);
    return formatSolanaAddress(raw);
  },

  formatAccountDisplay(stored: string): string {
    return stored;
  },

  formatRawBytes(raw: Uint8Array): string {
    if (raw.length === 32) {
      return formatSolanaAddress(raw);
    }
    return `0x${Buffer.from(raw).toString('hex')}`;
  },

  matchesRegistryAsset(assetTerm, regAsset): boolean {
    if (assetTerm.length !== 33) return false;
    const isToken2022Reg =
      regAsset.standard === 'token-2022' || regAsset.tokenProgram === TOKEN_2022_PROGRAM_ID;
    const termByte = assetTerm[0];
    return isToken2022Reg ? termByte === 0x01 : termByte === 0x00;
  },

  async checkDestinationWarnings({ address, reader }) {
    const solana = reader as SolanaReader;
    try {
      const wallet = await solana.getAccountInfo(address);
      if (wallet !== null && wallet.lamports > 0n) return [];
      const minimum = computeFreshDestinationMinimum(await readRentMinimum(solana));
      return [
        {
          code: 'solana_unfunded_destination',
          message: `This wallet holds no SOL yet, so the first payment in SOL has to be at least ${String(minimum)} lamports. Solana refuses a smaller amount to a new wallet.`,
        },
      ];
    } catch {
      // A failed read only loses the warning.
      return [];
    }
  },
};

/** The lamports that keep an account without data alive, at the price of the network. */
async function readRentMinimum(reader: SolanaReader): Promise<bigint> {
  const account = await reader.getAccountInfo(RENT_ACCOUNT);
  if (account === null) throw new Error(`Solana has no account ${RENT_ACCOUNT}`);
  const data = Buffer.from(account.data);
  const lamportsPerByte = Number(data.readBigUInt64LE(0));
  const exemptionThreshold = data.readDoubleLE(8);
  return BigInt(Math.floor(EMPTY_ACCOUNT_BYTES * lamportsPerByte * exemptionThreshold));
}
