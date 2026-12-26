import { randomBytes } from 'node:crypto';
import type { RpcProviderPool } from '@app/chain';
import { isHex } from 'viem';
import type { ChainFact, MonitorFamilyInput } from './adapter.js';
import { EIP7708_SYSTEM_ADDRESS, ERC20_TRANSFER_TOPIC } from './evm-logs.js';
import { toHex, toQuantity } from './evm-rpc.js';

const NICKS_PROXY_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const NICKS_PROXY_RUNTIME =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
/** Has coin on every chain, which a node wants to see before it estimates a payment. */
const FUNDED_SENDER = '0x000000000000000000000000000000000000dEaD';
/** What a payment to a new account costs at least with EIP-8037, instead of 21,000. */
const EIP8037_NEW_ACCOUNT_GAS = 180_000n;
const BLOCKS_BELOW_HEAD = 2;

type FactReader = (pool: RpcProviderPool, expected: unknown) => Promise<unknown>;

/** By the name that the registry has for each. */
const FACT_READERS: Readonly<Record<string, FactReader>> = {
  nickProxy: readNicksProxy,
  eip8037Rules: hasEip8037Rules,
  eip7708Logs: findFirstNativeLogs,
};

export function listEvmFacts({ network, pool, registry }: MonitorFamilyInput): ChainFact[] {
  const capabilities: Readonly<Record<string, unknown>> =
    registry.getNetwork(network)?.capabilities ?? {};
  return Object.entries(FACT_READERS)
    .filter(([name]) => name in capabilities)
    .map(([name, read]) => {
      const expected = capabilities[name];
      return { name, expected, read: () => read(pool, expected) };
    });
}

/** The proxy deploys our contracts. With EIP-8037 the transaction that installs it lacks gas. */
async function readNicksProxy(pool: RpcProviderPool): Promise<string> {
  const code = await pool.jsonRpc(
    'eth_getCode',
    [NICKS_PROXY_ADDRESS, 'latest'],
    { methodClass: 'block' },
    (answer: unknown) => {
      if (!isHex(answer)) throw new Error('The node did not answer with code');
      return answer.toLowerCase();
    },
  );
  if (code === NICKS_PROXY_RUNTIME) return 'present';
  return (await hasEip8037Rules(pool)) ? 'blocked' : 'installable';
}

async function hasEip8037Rules(pool: RpcProviderPool): Promise<boolean> {
  const newAccount = `0x${randomBytes(20).toString('hex')}`;
  const gas = await pool.jsonRpc(
    'eth_estimateGas',
    [{ from: FUNDED_SENDER, to: newAccount, value: '0x1' }],
    { methodClass: 'block' },
    toQuantity,
  );
  return gas >= EIP8037_NEW_ACCOUNT_GAS;
}

/** Returns the expected block unless the blocks around it, or those at the head, contradict it. */
async function findFirstNativeLogs(pool: RpcProviderPool, expected: unknown): Promise<unknown> {
  const head = Number(
    await pool.jsonRpc('eth_blockNumber', [], { methodClass: 'head' }, toQuantity),
  );
  if (typeof expected !== 'number' || expected > head) {
    return (await hasNativeLogs(pool, head - BLOCKS_BELOW_HEAD, head)) ? head : expected;
  }
  const before = expected - 1;
  if (await hasNativeLogs(pool, before, before)) return before;
  return (await hasNativeLogs(pool, expected, expected)) ? expected : null;
}

async function hasNativeLogs(pool: RpcProviderPool, from: number, to: number): Promise<boolean> {
  if (to < 0) return false;
  const filter = {
    address: EIP7708_SYSTEM_ADDRESS,
    topics: [ERC20_TRANSFER_TOPIC],
    fromBlock: toHex(BigInt(Math.max(0, from))),
    toBlock: toHex(BigInt(to)),
  };
  return pool.jsonRpc(
    'eth_getLogs',
    [filter],
    { methodClass: 'block' },
    (logs: readonly unknown[]) => logs.length > 0,
  );
}
