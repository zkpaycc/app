import { parseSweeperConfig } from '@app/domain';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { createSweeperSigningService, type SigningService } from './index.js';

const NETWORK = 'eip155:84532';
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const EVACUATION_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const KEYPAIR = JSON.stringify(Array.from({ length: 32 }, () => 7));

describe('createSweeperSigningService', () => {
  function create(env: Readonly<Record<string, string>>): SigningService {
    return createSweeperSigningService({
      config: parseSweeperConfig({ NODE_ENV: 'test', DATABASE_URL: 'x', REDIS_URL: 'x', ...env }),
      env,
      registry: createRegistryClient(getSnapshot()),
    });
  }

  function evacuate(service: SigningService): Promise<{ readonly signerAddress: string }> {
    return service.signEvacuate({
      network: NETWORK,
      to: EVACUATION_WALLET,
      value: 1n,
      nonce: 0n,
      gas: 21_000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
    });
  }

  it.each([KEY, KEY.slice(2), ` ${KEY}\n`])('reads a local key, however it is written', async (key) => {
    const service = create({ LOCAL_EVM_PRIVATE_KEY: key });

    expect(await service.getEvmSignerAddress()).toBe(ADDRESS);
  });

  it('gives every family the wallet of its own key', async () => {
    const service = create({
      LOCAL_EVM_PRIVATE_KEY: KEY,
      LOCAL_SOLANA_KEYPAIR_JSON: KEYPAIR,
      LOCAL_SUI_PRIVATE_KEY: KEY,
    });

    expect(await service.getEvmSignerAddress()).toBe(ADDRESS);
    expect(await service.getSolanaSignerAddress()).toMatch(/^[1-9A-HJ-NP-Za-km-z]{43,44}$/);
    expect(await service.getSuiSignerAddress()).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it.each([
    { LOCAL_EVM_PRIVATE_KEY: KEY, LOCAL_SOLANA_KEYPAIR_JSON: ' ' },
    { SIGNER_BACKEND: 'kms', KMS_EVM_KEY_NAME: 'projects/test/key', KMS_SOLANA_KEY_NAME: '' },
  ])('knows which families have a key', (env) => {
    const service = create(env);

    expect(['eip155', 'solana', 'sui'].filter((family) => service.hasFamilyKey(family))).toEqual([
      'eip155',
    ]);
  });

  it('names the variable that holds a broken keypair, and not what it holds', () => {
    expect(() => create({ LOCAL_SOLANA_KEYPAIR_JSON: '[1,2,3]' })).toThrow(
      /^LOCAL_SOLANA_KEYPAIR_JSON must be a JSON array of 32 or 64 bytes$/,
    );
  });

  it('keeps to the daily limit of a network', async () => {
    const service = create({
      LOCAL_EVM_PRIVATE_KEY: KEY,
      SIGNER_EVACUATE_TO: EVACUATION_WALLET,
      SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ [NETWORK]: '210000' }),
    });

    expect(await evacuate(service)).toMatchObject({ signerAddress: ADDRESS });
    await expect(evacuate(service)).rejects.toMatchObject({ code: 'daily_gas_cap_exceeded' });
  });

  it('empties its wallet only when an address for that is set', async () => {
    await expect(evacuate(create({ LOCAL_EVM_PRIVATE_KEY: KEY }))).rejects.toMatchObject({
      code: 'evacuate_disabled',
    });
  });
});
