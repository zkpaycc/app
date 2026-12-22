import type { Address, Hex } from 'viem';

export const FORK_PROFILES = ['osaka', 'amsterdam'] as const;
export type ForkProfile = (typeof FORK_PROFILES)[number];

export interface ForkChainPin {
  readonly caip2: string;
  readonly chainId: number;
  readonly networkRefHex: Hex;
  readonly pinnedBlock: number;
  readonly usdcAddress: Address;
  readonly forkUrlEnv: string;
}

export const FORK_CHAIN_PINS: Readonly<{
  readonly ethereum: ForkChainPin;
  readonly base: ForkChainPin;
}> = Object.freeze({
  ethereum: {
    caip2: 'eip155:1',
    chainId: 1,
    networkRefHex: '0x01',
    pinnedBlock: 26_683_977,
    usdcAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    forkUrlEnv: 'FORK_ETHEREUM_RPC_URL',
  },
  base: {
    caip2: 'eip155:8453',
    chainId: 8453,
    networkRefHex: '0x2105',
    pinnedBlock: 73_643_027,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    forkUrlEnv: 'FORK_BASE_RPC_URL',
  },
});

export const FORK_TEST_ACCOUNTS: Readonly<{
  readonly operatorKey: Hex;
  readonly operatorAddress: Address;
  readonly payerKey: Hex;
  readonly payerAddress: Address;
  readonly delegatedEoaKey: Hex;
  readonly delegatedEoaAddress: Address;
  readonly merchantDestination: Address;
}> = Object.freeze({
  operatorKey:
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  operatorAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  payerKey:
    '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  payerAddress: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  delegatedEoaKey:
    '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  delegatedEoaAddress: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  merchantDestination: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
});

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
