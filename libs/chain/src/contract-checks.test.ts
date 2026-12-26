import {
  decodeId,
  encodeId,
  type AnchorCheck,
  type AnchorFailure,
  type IdFields,
} from '@zkpay/core';
import { NETWORKS } from '@zkpay/registry';
import { eip155Adapter } from '@zkpay/sdk/evm';
import { mintId } from '@zkpay/sdk/mint';
import { solanaAdapter } from '@zkpay/sdk/solana';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { providerAt } from '../../../test/provider-at.js';
import { devnetAnswers } from '../../../test/recorded-contracts.js';
import { ContractChecks } from './contract-checks.js';
import { createPoolSolanaReader } from './families/solana-reader.js';
import { RpcProviderPool } from './provider-pool.js';

const { SOLANA_DEVNET, SEPOLIA, BASE_SEPOLIA } = NETWORKS;
const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const EVM_WALLET = `0x${'11'.repeat(20)}`;

describe('ContractChecks', () => {
  let node: JsonRpcTestServer;
  let contracts: ContractChecks;

  beforeEach(async () => {
    node = await startJsonRpcServer();
    node.answers = devnetAnswers();
    const pool = new RpcProviderPool({ network: SOLANA_DEVNET, providers: [providerAt(node.url)] });
    contracts = new ContractChecks(new Map([[SOLANA_DEVNET, createPoolSolanaReader(pool)]]));
  });

  afterEach(() => {
    node.close();
  });

  const check = (id: string): Promise<AnchorCheck> =>
    contracts.check(decodeId(id), solanaAdapter, SOLANA_DEVNET);

  const mint = async (): Promise<string> => {
    const { id } = await mintId({ network: SOLANA_DEVNET, asset: 'SOL' }, { destination: WALLET });
    return id;
  };

  /** The first thing that the SDK asks about a contract. */
  const countChecks = (): number =>
    node.requests.filter(({ method }) => method === 'getGenesisHash').length;

  it('asks once about a contract that the chain confirmed', async () => {
    const first = await check(await mint());
    const second = await check(await mint());

    expect(first).toMatchObject({ status: 'verified', anchor: { source: 'chain' } });
    expect(second).toEqual(first);
    expect(countChecks()).toBe(1);
  });

  it('asks once for all that ask at the same time', async () => {
    const ids = await Promise.all([mint(), mint(), mint()]);

    const checks = await Promise.all(ids.map(check));

    expect(checks.map(({ status }) => status)).toEqual(['verified', 'verified', 'verified']);
    expect(countChecks()).toBe(1);
  });

  it.each<[string, JsonRpcTestServer['answers'], AnchorCheck['status']]>([
    [
      'was not there yet',
      { getAccountInfo: { result: { context: { slot: 1 }, value: null } } },
      'unsupported',
    ],
    ['could not be read', { getAccountInfo: { error: { code: -32005 } } }, 'unchecked'],
  ])('asks again about a contract that %s', async (_name, answers, status) => {
    const id = await mint();
    node.answers = { ...node.answers, ...answers };
    expect((await check(id)).status).toBe(status);

    node.answers = devnetAnswers();

    expect((await check(id)).status).toBe('verified');
  });

  it.each<[string, Partial<IdFields>, AnchorFailure]>([
    ['address', { anchor: Buffer.alloc(32, 7) }, 'not-deployed'],
    ['version', { scheme: 2 }, 'unknown-scheme'],
  ])('asks about a contract with another %s on its own', async (_name, change, reason) => {
    const id = await mint();
    const other = encodeId({ ...decodeId(id).fields, ...change });

    expect((await check(id)).status).toBe('verified');
    expect(await check(other)).toEqual({ status: 'unsupported', reason });
  });

  it('asks each network about a contract that has the same address on all', async () => {
    const networkOf = async (network: string): Promise<Uint8Array | undefined> => {
      const { id } = await mintId({ network, asset: 'ETH' }, { destination: EVM_WALLET });
      const answer = await contracts.check(decodeId(id), eip155Adapter, network);
      return answer.status === 'verified' ? answer.anchor.network : undefined;
    };

    expect(await networkOf(SEPOLIA)).toEqual(Uint8Array.from([0xaa, 0x36, 0xa7]));
    expect(await networkOf(BASE_SEPOLIA)).toEqual(Uint8Array.from([0x01, 0x4a, 0x34]));
  });
});
