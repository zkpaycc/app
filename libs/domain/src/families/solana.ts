import {
  TOKEN_2022_PROGRAM_ID,
  computeFreshDestinationMinimum,
  formatSolanaAddress,
  parseSolanaAddress,
  readSolanaRentExemption,
  solanaAdapter,
  type SolanaReader,
} from '@zkpay/chains/solana';
import type { BackendFamilySpec } from './contract.js';

interface SolanaRentReader extends SolanaReader {
  readonly request?: (call: { readonly method: string; readonly params?: unknown }) => Promise<unknown>;
}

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

  async checkDestinationWarnings({ address, reader, check }) {
    const solana = reader as SolanaRentReader;
    try {
      if (check.status === 'accepted' && check.funded === true) return [];
      if (check.status !== 'accepted' || check.funded === undefined) {
        const wallet = await solana.getAccountInfo(address);
        if (wallet !== null && wallet.lamports > 0n) return [];
      }
      const { request } = solana;
      if (typeof request !== 'function') return [];
      const minimum = computeFreshDestinationMinimum(
        await readSolanaRentExemption({ request }),
      );
      return [
        {
          code: 'unfunded_destination',
          message: `This wallet holds no SOL yet, so the first payment in SOL has to be at least ${String(minimum)} lamports. Solana refuses a smaller amount to a new wallet.`,
        },
      ];
    } catch {
      return [];
    }
  },
};
