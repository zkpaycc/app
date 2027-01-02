import { decodeId, digest as digestOf, encodeId } from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/chains/evm';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/chains/evm/sweep';
import {
  encodeFunctionData,
  getAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { DailyGasCap, LocalKms, SigningService } from '../index.js';
import { eip155SigningDriver, type Eip155SweepRequest } from './eip155.js';

const NETWORK = 'eip155:84532';
const OPERATOR_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OPERATOR: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const EVACUATE_TO: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const { factory, factoryBytes } = schemeConstants();
const FACTORY = getAddress(factory);
const GWEI = 1_000_000_000n;
const GAS = 200_000n;
const DAILY_CAP = 50n * GWEI * GAS;

function mintId(networkRef = '014a34', anchor = factoryBytes): string {
  return encodeId({
    family: 1,
    scheme: 1,
    networkRef: Uint8Array.from(Buffer.from(networkRef, 'hex')),
    anchor,
    destination: new Uint8Array(20).fill(0x11),
    nonce: new Uint8Array(16).fill(0x44),
    terms: [],
  });
}

function sweepCallOf(id: string): { destination: Address; digest: Hex; assets: [Address] } {
  const { fields, payload } = decodeId(id);
  return {
    destination: getAddress(toHex(fields.destination)),
    digest: toHex(digestOf(payload)),
    assets: [zeroAddress],
  };
}

const sweep = ({ destination, digest, assets }: ReturnType<typeof sweepCallOf>): Hex =>
  encodeFunctionData({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    functionName: 'sweep',
    args: [destination, digest, assets],
  });

const sweepMany = (...calls: ReturnType<typeof sweepCallOf>[]): Hex =>
  encodeFunctionData({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    functionName: 'sweepMany',
    args: [calls.map((each) => ({ ...each, gasLimit: GAS }))],
  });

const id = mintId();
const call = sweepCallOf(id);

const request: Eip155SweepRequest = {
  network: NETWORK,
  to: FACTORY,
  value: 0n,
  data: sweep(call),
  nonce: 7n,
  gas: GAS,
  maxFeePerGas: 20n * GWEI,
  maxPriorityFeePerGas: GWEI,
  paymentIds: [id],
};

function createService(leftToday = DAILY_CAP): SigningService {
  return new SigningService({
    kms: new LocalKms({ nodeEnv: 'test', secp256k1Keys: { evm: OPERATOR_KEY } }),
    registry: createRegistryClient(getSnapshot()),
    familyKeyIds: { eip155: 'evm' },
    dailyGasCap: new DailyGasCap({
      caps: { [NETWORK]: DAILY_CAP },
      readSpent: (_, wallet) => Promise.resolve(wallet === OPERATOR ? DAILY_CAP - leftToday : 0n),
    }),
    evacuateTo: EVACUATE_TO,
  });
}

const service = createService();

describe('signing a sweep on an EVM network', () => {
  it.each([
    ['one deposit', sweep(call)],
    ['several deposits', sweepMany(call, call)],
  ])('signs a sweep of %s for the chain it is meant for', async (_, data) => {
    const signed = await service.signSweep(eip155SigningDriver, { ...request, data });
    const serializedTransaction = signed.rawTxHex as `0x02${string}`;

    expect(await recoverTransactionAddress({ serializedTransaction })).toBe(OPERATOR);
    expect(parseTransaction(serializedTransaction)).toMatchObject({
      chainId: 84532,
      to: FACTORY.toLowerCase(),
      data,
      nonce: 7,
      gas: GAS,
      maxFeePerGas: 20n * GWEI,
      maxPriorityFeePerGas: GWEI,
    });
    expect(signed.signerAddress).toBe(OPERATOR);
    expect(signed.txHash).toBe(keccak256(signed.rawTxHex));
  });

  const stranger = getAddress(`0x${'22'.repeat(20)}`);

  it.each<[string, Partial<Eip155SweepRequest>, string]>([
    ['calls another contract', { to: stranger }, 'target_not_factory'],
    ['sends money along', { value: 1n }, 'nonzero_value'],
    ['offers more than our highest fee', { maxFeePerGas: 500n * GWEI + 1n }, 'fee_cap_exceeded'],
    ['calls something else', { data: '0xdeadbeef' }, 'disallowed_selector'],
    ['reads instead of sweeping', { data: readCall() }, 'disallowed_selector'],
    ['sweeps nothing', { data: sweepMany() }, 'empty_batch'],
    [
      'pays another destination',
      { data: sweep({ ...call, destination: stranger }) },
      'payment_id_mismatch',
    ],
    [
      'pays another destination next to a known one',
      { data: sweepMany(call, { ...call, destination: stranger }) },
      'payment_id_mismatch',
    ],
    [
      'sweeps another payment to the same destination',
      { data: sweep({ ...call, digest: `0x${'33'.repeat(32)}` }) },
      'payment_id_mismatch',
    ],
    ['names no payment', { paymentIds: [] }, 'payment_id_mismatch'],
    ['names a broken id', { paymentIds: ['zkpay1broken'] }, 'invalid_payment_id'],
    ['names a payment of another network', { paymentIds: [mintId('2105')] }, 'payment_id_network_mismatch'],
    [
      'names a payment of another contract',
      { paymentIds: [mintId(undefined, new Uint8Array(20).fill(9))] },
      'payment_id_anchor_mismatch',
    ],
    ['is for a network without our contract', { network: 'eip155:999999' }, 'unknown_deployment'],
  ])('refuses a transaction that %s', async (_, change, code) => {
    await expect(service.signSweep(eip155SigningDriver, { ...request, ...change })).rejects.toMatchObject({ code });
  });

  it('counts all that it can cost against the daily cap', async () => {
    const cost = GAS * request.maxFeePerGas;

    await expect(createService(cost).signSweep(eip155SigningDriver, request)).resolves.toBeDefined();
    await expect(createService(cost - 1n).signSweep(eip155SigningDriver, request)).rejects.toMatchObject({
      code: 'daily_gas_cap_exceeded',
    });
  });

  function readCall(): Hex {
    return encodeFunctionData({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, functionName: 'SCHEME_ID' });
  }
});

describe('signing a replacement', () => {
  const replaces = {
    network: NETWORK,
    signerAddress: OPERATOR,
    status: 'broadcast',
    nonce: 7n,
    gas: GAS,
    maxFeePerGas: 20n * GWEI,
    maxPriorityFeePerGas: GWEI,
  };
  const replacement: Eip155SweepRequest = {
    ...request,
    maxFeePerGas: (20n * GWEI * 1125n) / 1000n,
    maxPriorityFeePerGas: (GWEI * 1125n) / 1000n,
    replaces,
  };

  it('signs one that offers an eighth more', async () => {
    await expect(service.signSweep(eip155SigningDriver, replacement)).resolves.toBeDefined();
  });

  it.each<[string, Partial<Eip155SweepRequest>, string]>([
    ['raises the fee too little', { maxFeePerGas: 22n * GWEI }, 'replace_bump_too_small'],
    ['raises the tip too little', { maxPriorityFeePerGas: GWEI }, 'replace_bump_too_small'],
    ['has another nonce', { nonce: 8n }, 'replace_nonce_mismatch'],
    [
      'replaces one that was never sent',
      { replaces: { ...replaces, status: 'signed' } },
      'replace_not_broadcast',
    ],
    [
      'replaces one of another network',
      { replaces: { ...replaces, network: 'eip155:1' } },
      'replace_mismatch',
    ],
    [
      'replaces one of another signer',
      { replaces: { ...replaces, signerAddress: EVACUATE_TO } },
      'replace_mismatch',
    ],
  ])('refuses one that %s', async (_, change, code) => {
    await expect(
      service.signSweep(eip155SigningDriver, { ...replacement, ...change }),
    ).rejects.toMatchObject({ code });
  });

  it.each([
    ['the same gas', GAS],
    ['more gas', 2n * GAS],
  ])('counts only what it adds against the daily cap when it may use %s, as just one of the two is mined', async (_, gas) => {
    const raised = { ...replacement, gas };
    const added = gas * raised.maxFeePerGas - GAS * replaces.maxFeePerGas;

    await expect(createService(added).signSweep(eip155SigningDriver, raised)).resolves.toBeDefined();
    await expect(createService(added - 1n).signSweep(eip155SigningDriver, raised)).rejects.toMatchObject({
      code: 'daily_gas_cap_exceeded',
    });
  });

  it('gives nothing back to the daily cap when it can cost less', async () => {
    const service = createService(GAS * request.maxFeePerGas);
    await service.signSweep(eip155SigningDriver, { ...replacement, gas: GAS / 2n });

    await service.signSweep(eip155SigningDriver, request);
    await expect(
      service.signSweep(eip155SigningDriver, { ...request, gas: 1n }),
    ).rejects.toMatchObject({ code: 'daily_gas_cap_exceeded' });
  });
});

describe('emptying the operator wallet', () => {
  const evacuation = {
    network: NETWORK,
    to: EVACUATE_TO,
    value: 1_000n,
    nonce: 2n,
    gas: 21_000n,
    maxFeePerGas: 10n * GWEI,
    maxPriorityFeePerGas: GWEI,
  };

  it('signs a plain transfer to the address that was set up for it', async () => {
    const { rawTxHex } = await service.signEvacuate(eip155SigningDriver, evacuation);

    expect(parseTransaction(rawTxHex)).toMatchObject({
      chainId: 84532,
      to: EVACUATE_TO.toLowerCase(),
      value: 1_000n,
      nonce: 2,
    });
  });

  it('is possible although the daily cap is used up', async () => {
    await expect(createService(0n).signEvacuate(eip155SigningDriver, evacuation)).resolves.toBeDefined();
  });

  it.each([
    ['to any other address', { to: OPERATOR }, 'evacuate_target_mismatch'],
    ['of nothing', { value: 0n }, 'evacuate_zero_value'],
    ['above our highest fee', { maxFeePerGas: 500n * GWEI + 1n }, 'fee_cap_exceeded'],
  ])('refuses a transfer %s', async (_, change, code) => {
    await expect(
      service.signEvacuate(eip155SigningDriver, { ...evacuation, ...change }),
    ).rejects.toMatchObject({ code });
  });
});

describe('cancelling a stuck EVM nonce', () => {
  const replaces = {
    network: NETWORK,
    signerAddress: OPERATOR,
    status: 'broadcast',
    nonce: 7n,
    gas: GAS,
    maxFeePerGas: 20n * GWEI,
    maxPriorityFeePerGas: GWEI,
  };
  const cancelRequest = {
    network: NETWORK,
    nonce: 7n,
    maxFeePerGas: (20n * GWEI * 1125n) / 1000n,
    maxPriorityFeePerGas: (GWEI * 1125n) / 1000n,
    replaces,
  };

  it.each(['broadcast', 'signed'])('signs a 0-value 21k self-transfer replacing a %s tx', async (status) => {
    const signed = await service.signCancel(eip155SigningDriver, {
      ...cancelRequest,
      replaces: { ...replaces, status },
    });
    const serializedTransaction = signed.rawTxHex as `0x02${string}`;

    expect(await recoverTransactionAddress({ serializedTransaction })).toBe(OPERATOR);
    const parsed = parseTransaction(serializedTransaction);
    expect(parsed).toMatchObject({
      chainId: 84532,
      to: OPERATOR.toLowerCase(),
      nonce: 7,
      gas: 21_000n,
      maxFeePerGas: cancelRequest.maxFeePerGas,
      maxPriorityFeePerGas: cancelRequest.maxPriorityFeePerGas,
    });
    expect(parsed.value ?? 0n).toBe(0n);
    expect(parsed.data ?? '0x').toBe('0x');
  });

  it('costs nothing of the daily limit when it is cheaper than the stuck sweep it replaces', async () => {
    await expect(createService(0n).signCancel(eip155SigningDriver, cancelRequest)).resolves.toBeDefined();
  });

  it.each<[string, Partial<typeof cancelRequest>, string]>([
    ['raises the fee too little', { maxFeePerGas: 22n * GWEI }, 'replace_bump_too_small'],
    ['raises the tip too little', { maxPriorityFeePerGas: GWEI }, 'replace_bump_too_small'],
    ['offers more than our highest fee', { maxFeePerGas: 500n * GWEI + 1n }, 'fee_cap_exceeded'],
    ['has another nonce', { nonce: 8n }, 'replace_nonce_mismatch'],
    [
      'replaces an included tx',
      { replaces: { ...replaces, status: 'included' } },
      'replace_not_broadcast',
    ],
    [
      'replaces another network',
      { replaces: { ...replaces, network: 'eip155:1' } },
      'replace_mismatch',
    ],
  ])('refuses a cancel that %s', async (_, change, code) => {
    await expect(
      service.signCancel(eip155SigningDriver, { ...cancelRequest, ...change }),
    ).rejects.toMatchObject({ code });
  });
});
