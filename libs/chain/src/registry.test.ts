import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SNAPSHOT_SHA256, getSnapshot } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { openTemporaryFolder } from '../../../test/temporary-folder.js';
import { RegistryProvider } from './registry.js';

const BASE = 'eip155:8453';
const BASE_SEPOLIA = 'eip155:84532';

describe('RegistryProvider', () => {
  it('reads the snapshot that the registry package was released with', () => {
    const { sha256, client } = new RegistryProvider();

    expect(sha256).toBe(SNAPSHOT_SHA256);
    expect(client.getNetwork(BASE)).toMatchObject({ family: 'eip155', testnet: false });
  });

  it('reads another snapshot to try a network out', async () => {
    await using resources = new AsyncDisposableStack();
    const overridePath = join(await openTemporaryFolder(resources), 'registry.json');
    const { networks, ...snapshot } = getSnapshot();
    const renamed = networks.map((network) => ({ ...network, name: `Our ${network.name}` }));
    await writeFile(overridePath, JSON.stringify({ ...snapshot, networks: renamed }));

    const { sha256, client } = new RegistryProvider({ overridePath });

    expect(client.getNetwork(BASE)?.name).toMatch(/^Our /);
    expect(sha256).not.toBe(SNAPSHOT_SHA256);
  });

  it('knows which networks are enabled', () => {
    const provider = new RegistryProvider({ enabledNetworks: [BASE] });

    expect(provider.isNetworkEnabled(BASE)).toBe(true);
    expect(provider.isNetworkEnabled(BASE_SEPOLIA)).toBe(false);
  });

  it('refuses a network that the registry does not list', () => {
    expect(() => new RegistryProvider({ enabledNetworks: ['eip155:99999999'] })).toThrow(
      'eip155:99999999, which the registry does not list',
    );
  });

  it.each([BASE, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'sui:mainnet'])(
    'refuses %s where only testnets are allowed',
    (mainnet) => {
      const testnetOnly = (enabledNetworks: readonly string[]): RegistryProvider =>
        new RegistryProvider({ testnetOnly: true, enabledNetworks });

      expect(testnetOnly([BASE_SEPOLIA]).isNetworkEnabled(BASE_SEPOLIA)).toBe(true);
      expect(() => testnetOnly([BASE_SEPOLIA, mainnet])).toThrow(`the mainnet ${mainnet}`);
    },
  );
});
