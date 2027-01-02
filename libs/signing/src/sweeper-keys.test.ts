import { parseSweeperConfig } from '@app/domain';
import { decodeId, digest as digestOf } from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/chains/evm';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/chains/evm/sweep';
import { mintId } from '@zkpay/sdk/mint';
import { encodeFunctionData, getAddress, toHex, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  createSweeperSigningService,
  eip155SigningDriver,
  solanaSigningDriver,
  suiSigningDriver,
  type SigningService,
} from './index.js';

const NETWORK = 'eip155:84532';
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OTHER_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const KEYPAIR = JSON.stringify(Array.from({ length: 32 }, () => 7));

describe('createSweeperSigningService', () => {
  function create(env: Readonly<Record<string, string>>, spentToday = 0n): SigningService {
    return createSweeperSigningService({
      config: parseSweeperConfig({ NODE_ENV: 'test', DATABASE_URL: 'x', REDIS_URL: 'x', ...env }),
      env,
      registry: createRegistryClient(getSnapshot()),
      readSpentToday: () => Promise.resolve(spentToday),
    });
  }

  async function signSweep(service: SigningService): Promise<{ readonly signerAddress: string }> {
    const { id } = await mintId(
      { network: 'base-sepolia', asset: 'ETH' },
      { destination: OTHER_WALLET },
    );
    return service.signSweep(eip155SigningDriver, {
      network: NETWORK,
      to: getAddress(schemeConstants().factory),
      value: 0n,
      data: encodeFunctionData({
        abi: ZKPAY_DEPOSIT_FACTORY_ABI,
        functionName: 'sweep',
        args: [OTHER_WALLET, toHex(digestOf(decodeId(id).payload)), [zeroAddress]],
      }),
      nonce: 0n,
      gas: 100_000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
      paymentIds: [id],
    });
  }

  function evacuate(service: SigningService): Promise<{ readonly signerAddress: string }> {
    return service.signEvacuate(eip155SigningDriver, {
      network: NETWORK,
      to: OTHER_WALLET,
      value: 1n,
      nonce: 0n,
      gas: 21_000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
    });
  }

  it.each([
    ['with 0x', KEY],
    ['without 0x', KEY.slice(2)],
    ['with blanks around it', ` ${KEY}\n`],
  ])('reads a local key that is written %s', async (_, key) => {
    const service = create({ LOCAL_EVM_PRIVATE_KEY: key });

    expect(await service.getAddress(eip155SigningDriver)).toBe(ADDRESS);
  });

  it('gives every family the wallet of its own key', async () => {
    const service = create({
      LOCAL_EVM_PRIVATE_KEY: KEY,
      LOCAL_SOLANA_KEYPAIR_JSON: KEYPAIR,
      LOCAL_SUI_PRIVATE_KEY: KEY,
    });

    expect(await service.getAddress(eip155SigningDriver)).toBe(ADDRESS);
    expect(await service.getAddress(solanaSigningDriver)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{43,44}$/);
    expect(await service.getAddress(suiSigningDriver)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it.each([
    ['here', { LOCAL_EVM_PRIVATE_KEY: KEY, LOCAL_SOLANA_KEYPAIR_JSON: ' ' }],
    [
      'in Cloud KMS',
      { SIGNER_BACKEND: 'kms', KMS_EVM_KEY_NAME: 'projects/test/key', KMS_SOLANA_KEY_NAME: '' },
    ],
  ])('knows which families have a key %s', (_, env) => {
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
    const env = {
      LOCAL_EVM_PRIVATE_KEY: KEY,
      SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ [NETWORK]: '1000000' }),
    };

    expect(await signSweep(create(env, 0n))).toMatchObject({ signerAddress: ADDRESS });
    await expect(signSweep(create(env, 1n))).rejects.toMatchObject({
      code: 'daily_gas_cap_exceeded',
    });
  });

  it('knows no limit on a network that has none', async () => {
    const service = create({ LOCAL_EVM_PRIVATE_KEY: KEY }, 10n ** 30n);

    expect(await signSweep(service)).toMatchObject({ signerAddress: ADDRESS });
  });

  it('empties its wallet only when an address for that is set', async () => {
    const env = { LOCAL_EVM_PRIVATE_KEY: KEY };

    expect(await evacuate(create({ ...env, SIGNER_EVACUATE_TO: OTHER_WALLET }))).toMatchObject({
      signerAddress: ADDRESS,
    });
    await expect(evacuate(create(env))).rejects.toMatchObject({ code: 'evacuate_disabled' });
  });
});
