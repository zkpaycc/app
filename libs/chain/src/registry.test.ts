import { SNAPSHOT_SHA256, createRegistryClient, getSnapshot } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { writeRegistry } from '../../../test/registry.js';
import { RegistryProvider, listServedNetworks } from './registry.js';

const BASE = 'eip155:8453';

describe('RegistryProvider', () => {
  it('reads the snapshot that the registry package was released with', () => {
    const { sha256, client } = new RegistryProvider();

    expect(sha256).toBe(SNAPSHOT_SHA256);
    expect(client.getNetwork(BASE)).toMatchObject({ family: 'eip155', testnet: false });
  });

  it('reads another snapshot to try a network out', async () => {
    await using resources = new AsyncDisposableStack();
    const { networks, ...snapshot } = getSnapshot();
    const renamed = networks.map((network) => ({ ...network, name: `Our ${network.name}` }));
    const overridePath = await writeRegistry(resources, { ...snapshot, networks: renamed });

    const { sha256, client } = new RegistryProvider({ overridePath });

    expect(client.getNetwork(BASE)?.name).toMatch(/^Our /);
    expect(sha256).not.toBe(SNAPSHOT_SHA256);
  });
});

describe('listServedNetworks', () => {
  /** Which networks are served when the contracts on Base, oldest first, have these statuses. */
  function listServed(...statuses: readonly string[]): readonly string[] {
    const snapshot = getSnapshot();
    const onBase = snapshot.schemeDeployments.find(({ caip2 }) => caip2 === BASE);
    const schemeDeployments = statuses.map((status, index) => ({
      ...(onBase ?? expect.unreachable()),
      scheme: `eip155/${String(index + 1)}`,
      status,
    }));
    const registry = createRegistryClient({ ...snapshot, schemeDeployments });
    return listServedNetworks(registry).map(({ caip2 }) => caip2);
  }

  it.each([
    [['active']],
    [['issuance-closed']],
    [['issuance-closed', 'active']],
    [['recovery-only', 'active']],
  ])('has a network once when its contracts are %j', (statuses) => {
    expect(listServed(...statuses)).toEqual([BASE]);
  });

  it.each([[[]], [['planned']], [['recovery-only']]])(
    'leaves a network out when its contracts are %j',
    (statuses) => {
      expect(listServed(...statuses)).toEqual([]);
    },
  );
});
