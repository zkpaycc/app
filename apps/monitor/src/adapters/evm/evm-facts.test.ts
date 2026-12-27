import { RegistryProvider } from '@app/chain';
import { afterEach, describe, expect, it } from 'vitest';
import { startEvmNodes, type EvmNodes, type NodeAnswers } from '../../../../../test/evm-nodes.js';
import { listEvmFacts } from './evm-facts.js';

const BASE = 'eip155:8453';
const SEPOLIA = 'eip155:11155111';
/** EIP-7708 logs native transfers in the name of this address. */
const SYSTEM_ADDRESS = '0xfffffffffffffffffffffffffffffffffffffffe';
/** The block since which Sepolia writes a log for native transfers. */
const FIRST_LOG_BLOCK = 11_856_337;
const NICKS_PROXY = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const NICKS_PROXY_RUNTIME =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
const TRANSFER_GAS = { result: '0x5208' };
const TRANSFER_GAS_SINCE_EIP8037 = { result: '0x32a1f' };
/** Some chains count what they pay to the chain below them as gas. */
const TRANSFER_GAS_WITH_L1_FEE = { result: '0x186a0' };

describe('the facts of an EVM chain', () => {
  const registry = new RegistryProvider().client;
  let nodes: EvmNodes;

  afterEach(() => {
    nodes.close();
  });

  async function read(network: string, name: string, answers: NodeAnswers): Promise<unknown> {
    nodes = await startEvmNodes(network, [answers]);
    const facts = listEvmFacts({ network, pool: nodes.pool, registry });
    return facts.find((fact) => fact.name === name)?.read();
  }

  /** Answers with a log for each of the given blocks that a request covers. */
  const logsIn =
    (...blocks: number[]) =>
    ({ address, fromBlock, toBlock }: Record<'address' | 'fromBlock' | 'toBlock', string>) => ({
      result: blocks.filter(
        (block) =>
          address === SYSTEM_ADDRESS && block >= Number(fromBlock) && block <= Number(toBlock),
      ),
    });

  it('are what the registry says about it', async () => {
    nodes = await startEvmNodes(BASE, [{}]);
    const facts = listEvmFacts({ network: BASE, pool: nodes.pool, registry });
    expect(facts.map(({ name, expected }) => [name, expected])).toEqual([
      ['nickProxy', 'present'],
      ['eip8037Rules', false],
      ['eip7708Logs', null],
    ]);
  });

  it.each([
    ['present', NICKS_PROXY_RUNTIME.toUpperCase().replace('0X', '0x'), TRANSFER_GAS],
    ['installable', '0x', TRANSFER_GAS],
    ['blocked', '0x', TRANSFER_GAS_SINCE_EIP8037],
  ])("finds that Nick's proxy is %s", async (state, code, gas) => {
    const answers = {
      eth_getCode: (address: string) => ({ result: address === NICKS_PROXY ? code : '0x' }),
      eth_estimateGas: gas,
    };
    expect(await read(BASE, 'nickProxy', answers)).toBe(state);
  });

  it.each([
    [false, TRANSFER_GAS],
    [false, TRANSFER_GAS_WITH_L1_FEE],
    [true, TRANSFER_GAS_SINCE_EIP8037],
  ])('finds whether new accounts cost more gas: %s', async (costsMore, gas) => {
    expect(await read(BASE, 'eip8037Rules', { eth_estimateGas: gas })).toBe(costsMore);
  });

  it('measures the gas with an address that nobody can have paid yet', async () => {
    nodes = await startEvmNodes(BASE, [{ eth_estimateGas: TRANSFER_GAS }]);
    const facts = listEvmFacts({ network: BASE, pool: nodes.pool, registry });
    const rules = facts.find(({ name }) => name === 'eip8037Rules');
    await rules?.read();
    await rules?.read();
    const receivers = nodes.servers[0]?.requests.map(
      ({ params: [call] }) => call as { to: string },
    );
    expect(new Set(receivers?.map(({ to }) => to)).size).toBe(2);
  });

  it.each([
    ['none where none are expected', BASE, 100, [], null],
    ['the head when its logs come unexpected', BASE, 100, [99], 100],
    ['the block they start at', SEPOLIA, 12_000_000, [FIRST_LOG_BLOCK], FIRST_LOG_BLOCK],
    [
      'the block before, when it has some already',
      SEPOLIA,
      12_000_000,
      [FIRST_LOG_BLOCK - 1, FIRST_LOG_BLOCK],
      FIRST_LOG_BLOCK - 1,
    ],
    ['none when they did not start as expected', SEPOLIA, 12_000_000, [], null],
    ['the expected block before it exists', SEPOLIA, 1_000, [], FIRST_LOG_BLOCK],
    ['the head when they start before the expected block', SEPOLIA, 1_000, [998], 1_000],
  ])('finds the first block with logs of native transfers: %s', async (...example) => {
    const [, network, head, blocksWithLogs, first] = example;
    const answers = {
      eth_blockNumber: { result: `0x${head.toString(16)}` },
      eth_getLogs: logsIn(...blocksWithLogs),
    };
    expect(await read(network, 'eip7708Logs', answers)).toBe(first);
  });

  it.each(['nickProxy', 'eip8037Rules', 'eip7708Logs'])(
    'does not guess %s when the node refuses to tell',
    async (name) => {
      const refused = { error: { code: -32601, message: 'method not available' } };
      const answers = {
        eth_blockNumber: { result: '0x64' },
        eth_getCode: refused,
        eth_estimateGas: refused,
        eth_getLogs: refused,
      };
      await expect(read(BASE, name, answers)).rejects.toThrow('method not available');
    },
  );
});
