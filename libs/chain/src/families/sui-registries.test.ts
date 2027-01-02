import { randomBytes } from 'node:crypto';
import type { SuiReader } from '@zkpay/core';
import { createLogger } from '@app/domain';
import type { SchemeDeployment } from '@zkpay/registry';
import { deriveSuiRegistryId, formatSuiAddress, parseSuiAddress } from '@zkpay/sdk/sui';
import { describe, expect, it, vi } from 'vitest';
import { SuiRegistryDirectory } from './sui-registries.js';

const NETWORK = 'sui:testnet';
const PACKAGE_ID = formatSuiAddress(randomBytes(32));
const ROOT_ID = formatSuiAddress(randomBytes(32));
const REG_0 = deriveSuiRegistryId(ROOT_ID, 0n);
const REG_1 = deriveSuiRegistryId(ROOT_ID, 1n);
const REG_2 = deriveSuiRegistryId(ROOT_ID, 2n);

const DEPLOYMENT: SchemeDeployment = {
  caip2: NETWORK,
  scheme: 'sui/1',
  status: 'active',
  anchor: REG_0,
  packageId: PACKAGE_ID,
  rootId: ROOT_ID,
  registries: [REG_0],
  deployTx: '7BM4nsf59u3xM4q6FbQskDYh5B6qEtqQ4oMfGCyvVTSW',
  deployBlock: 424634057,
};

function rootBcs(rootId: string, count: bigint): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set(parseSuiAddress(rootId), 0);
  new DataView(bytes.buffer).setBigUint64(32, count, true);
  return bytes;
}

function fakeReader(count: bigint): SuiReader {
  return {
    chainIdentifier: vi.fn(),
    getPublishTransaction: vi.fn(),
    getBalance: vi.fn(),
    listCoins: vi.fn(),
    getObject: vi.fn().mockResolvedValue({
      objectId: ROOT_ID,
      type: `${PACKAGE_ID}::deposit::Root`,
      content: { ownerType: 'Shared', bcs: rootBcs(ROOT_ID, count) },
    }),
  };
}

describe('SuiRegistryDirectory', () => {
  const logger = createLogger('test', { sink: () => undefined });

  it('reads Root.count, derives every shard, caches within TTL, and coalesces concurrent reads', async () => {
    const getObject = vi.fn().mockResolvedValue({
      objectId: ROOT_ID,
      type: `${PACKAGE_ID}::deposit::Root`,
      content: { ownerType: 'Shared', bcs: rootBcs(ROOT_ID, 3n) },
    });
    const reader: SuiReader = {
      chainIdentifier: vi.fn(),
      getPublishTransaction: vi.fn(),
      getBalance: vi.fn(),
      listCoins: vi.fn(),
      getObject,
    };
    const directory = new SuiRegistryDirectory(logger, 60_000);

    const [first, second] = await Promise.all([
      directory.list(NETWORK, DEPLOYMENT, reader),
      directory.list(NETWORK, DEPLOYMENT, reader),
    ]);
    const third = await directory.list(NETWORK, DEPLOYMENT, reader);

    expect(getObject).toHaveBeenCalledTimes(1);
    expect(first).toEqual([
      { id: REG_0, index: 0 },
      { id: REG_1, index: 1 },
      { id: REG_2, index: 2 },
    ]);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  });

  it('falls back to listed activeAnchors when Root cannot be read', async () => {
    const reader: SuiReader = {
      chainIdentifier: vi.fn(),
      getPublishTransaction: vi.fn(),
      getBalance: vi.fn(),
      listCoins: vi.fn(),
      getObject: vi.fn().mockRejectedValue(new Error('rpc down')),
    };
    const directory = new SuiRegistryDirectory(logger, 60_000);

    await expect(directory.list(NETWORK, DEPLOYMENT, reader)).resolves.toEqual([
      { id: REG_0, index: 0 },
    ]);
  });

  it('filters excluded registries by index or address and refuses when none remain', async () => {
    const reader = fakeReader(3n);
    const directory = new SuiRegistryDirectory(logger, 60_000);

    const picked = await directory.pick(NETWORK, DEPLOYMENT, reader, ['0', REG_2]);
    expect(picked).toBe(REG_1);

    await expect(
      directory.pick(NETWORK, DEPLOYMENT, reader, ['0', '1', REG_2]),
    ).rejects.toThrow('No active Sui registries are open');
  });
});
