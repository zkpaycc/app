import type { Address } from 'viem';

const FORK_PROFILES = ['osaka', 'amsterdam'] as const;
export type ForkProfile = (typeof FORK_PROFILES)[number];

export interface ForkChain {
  readonly caip2: string;
  readonly chainId: number;
  readonly usdcAddress: Address;
}

export const FORK_CHAINS = {
  ethereum: {
    caip2: 'eip155:1',
    chainId: 1,
    usdcAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  },
  base: {
    caip2: 'eip155:8453',
    chainId: 8453,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  },
} as const satisfies Record<string, ForkChain>;

/** Accounts that every Anvil holds money for, with keys that are public. */
export const FORK_TEST_ACCOUNTS = {
  operatorKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  operatorAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  payerAddress: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  delegatedEoaKey: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  delegatedEoaAddress: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  merchantDestination: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
} as const;

export const FORK_DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';

export const FORK_REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

export function resolveSelectedForkProfiles(): readonly ForkProfile[] {
  const raw = process.env['ZKPAY_FORK_PROFILE']?.trim().toLowerCase();
  if (raw === undefined || raw.length === 0 || raw === 'all') {
    return FORK_PROFILES;
  }
  if (raw === 'osaka' || raw === 'amsterdam') {
    return [raw];
  }
  throw new Error(`Invalid ZKPAY_FORK_PROFILE="${raw}". Expected "osaka", "amsterdam", or "all".`);
}
