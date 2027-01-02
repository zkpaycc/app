import type { RpcProviderPool } from '@app/chain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';
import { numberToHex, zeroAddress } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { TransferItem } from '../../core/adapter.js';
import { EvmSweepAdapter } from './evm-adapter.js';

const NETWORK = 'eip155:8453';
const FACTORY = '0xcE00271F04389E6A20b228Fb740EE9d5c7f45EB0';
const ORACLE = '0x420000000000000000000000000000000000000F';
const SIGNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

function createAdapter(l1FeeAnswer: { readonly ok: true; readonly result: `0x${string}` } | 'throw') {
  const registry = {
    getSchemeDeployment: () => ({ anchor: FACTORY }),
    getNetwork: () => ({
      finality: { kind: 'depth', value: 100, reorgWindow: 128, estimatedSeconds: 20 },
      fees: {
        eip1559: true,
        l1FeeMethod: 'opGasPriceOracle',
        l1FeeOracle: ORACLE,
        l1DataBytes: 224,
        maxFeePerGas: '50000000000',
      },
    }),
  } as unknown as RegistryClient;

  const jsonRpcBatch = vi.fn((calls: readonly { readonly method: string; readonly params: readonly unknown[] }[]) => {
    const first = calls[0]?.method;
    if (first === 'eth_gasPrice') {
      return Promise.resolve([
        { ok: true, result: numberToHex(1_000_000_000n) },
        { ok: true, result: numberToHex(100_000_000n) },
        { ok: true, result: numberToHex(10n ** 18n) },
      ]);
    }
    if (calls.length === 1 && first === 'eth_call') {
      if (l1FeeAnswer === 'throw') return Promise.reject(new Error('oracle unavailable'));
      return Promise.resolve([l1FeeAnswer]);
    }
    return Promise.resolve([
      { ok: true, result: numberToHex(10_000_000n) },
      { ok: true, result: numberToHex(100_000n) },
    ]);
  });

  const pool = {
    readAll: vi.fn(() => Promise.resolve([1n])),
    jsonRpcBatch,
  } as unknown as RpcProviderPool;

  return new EvmSweepAdapter({
    network: NETWORK,
    registry,
    pool,
    signing: {} as SigningService,
    logger: {} as never,
  });
}

const ITEM: TransferItem = {
  digest: Buffer.alloc(32, 1),
  asset: `${NETWORK}/slip44:60`,
  threshold: 1_000_000n,
  idBytes: Buffer.alloc(32, 2),
  depositAddress: '0x1111111111111111111111111111111111111111',
  destination: Buffer.from(zeroAddress.slice(2), 'hex'),
  attempts: 0,
  lastError: null,
  maxBatchSize: null,
};

describe('EvmSweepAdapter OP-Stack L1 fee', () => {
  it('reads opGasPriceOracle once in getAccountState and adds it to estimatedCostNative', async () => {
    const adapter = createAdapter({ ok: true, result: numberToHex(5_000n) });
    const ctx = await adapter.getAccountState(SIGNER, 0n);
    const sim = await adapter.simulate(ITEM, ctx);

    expect(ctx.opL1Fee).toBe(5_000n);
    expect(sim.kind).toBe('ready');
    if (sim.kind === 'ready') {
      expect(sim.prepared.estimatedCostNative).toBe(100_000n * 1_000_000_000n + 5_000n);
    }
  });

  it('falls back safely to 0n when the L1 fee oracle fails', async () => {
    const adapter = createAdapter('throw');
    const ctx = await adapter.getAccountState(SIGNER, 0n);

    expect(ctx.opL1Fee).toBe(0n);
  });
});
