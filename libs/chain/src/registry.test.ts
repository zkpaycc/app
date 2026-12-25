import { SNAPSHOT_SHA256 } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { RegistryProvider } from './registry.js';

const BASE = 'eip155:8453';
const BASE_SEPOLIA = 'eip155:84532';

describe('RegistryProvider', () => {
  it('reads the snapshot that the registry package was released with', () => {
    const { sha256, client, isOverride } = new RegistryProvider({ nodeEnv: 'production' });

    expect(sha256).toBe(SNAPSHOT_SHA256);
    expect(client.getNetwork(BASE)).toMatchObject({ family: 'eip155', testnet: false });
    expect(isOverride).toBe(false);
  });

  it('takes no other snapshot in production', () => {
    const overridePath = '/tmp/snapshot.json';

    expect(() => new RegistryProvider({ nodeEnv: 'production', overridePath })).toThrow(
      'REGISTRY_OVERRIDE_PATH is forbidden',
    );
  });

  it('knows which networks are enabled', () => {
    const provider = new RegistryProvider({ enabledNetworks: [BASE] });

    expect(provider.isNetworkEnabled(BASE)).toBe(true);
    expect(provider.isNetworkEnabled(BASE_SEPOLIA)).toBe(false);
  });

  it('refuses a network that the registry does not list', () => {
    expect(() => new RegistryProvider({ enabledNetworks: ['eip155:99999999'] })).toThrow(
      'unknown network "eip155:99999999"',
    );
  });

  it.each([BASE, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'sui:mainnet'])(
    'refuses %s where only testnets are allowed',
    (mainnet) => {
      const testnetOnly = (enabledNetworks: readonly string[]): RegistryProvider =>
        new RegistryProvider({ testnetOnly: true, enabledNetworks });

      expect(testnetOnly([BASE_SEPOLIA]).isNetworkEnabled(BASE_SEPOLIA)).toBe(true);
      expect(() => testnetOnly([BASE_SEPOLIA, mainnet])).toThrow(`mainnet network "${mainnet}"`);
    },
  );
});
