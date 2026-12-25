import { randomBytes } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import { createLogger } from '@app/domain';
import type { ModuleContext } from '@app/process-host';
import { address, createKeyPairSignerFromPrivateKeyBytes, type Address } from '@solana/kit';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { formatSolanaAddress } from '@zkpay/sdk/solana';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  arrivalAt,
  insertPayment,
  mintPayment,
  openEmptyDatabase,
  recordTransfers,
} from '../../../test/payments.js';
import { providerAt, rpcConfigOf } from '../../../test/provider-at.js';
import { SolanaNode } from '../../../test/solana/solana-node.js';
import { SolanaVm } from '../../../test/solana/solana-vm.js';
import { DualSourcePriceReader } from './economics.js';
import { SweeperModule, type SweeperModuleOverrides } from './sweeper-module.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const EVM_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TESTNET = 'eip155:84532';
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOL = `${SOLANA_DEVNET}/slip44:501`;
const MAINNET = 'eip155:8453';
const DAILY_CAP = JSON.stringify({ [MAINNET]: '1000000' });
const prices = new DualSourcePriceReader({
  primary: () => Promise.resolve(null),
  secondary: () => Promise.resolve(null),
});

describe('SweeperModule', () => {
  let context: ModuleContext;
  let started: SweeperModule[];
  let logs: string[];

  beforeAll(async () => {
    const dataSource = await openEmptyDatabase();
    const snapshot = getSnapshot();
    const testnet = snapshot.schemeDeployments.find(({ caip2 }) => caip2 === TESTNET);
    const client = createRegistryClient({
      ...snapshot,
      schemeDeployments: snapshot.schemeDeployments.map((deployment) =>
        deployment.caip2 === MAINNET && testnet !== undefined
          ? { ...testnet, caip2: MAINNET }
          : deployment,
      ),
    });
    context = {
      dataSource,
      redis: new Redis(REDIS_URL),
      registry: Object.assign(new RegistryProvider({ nodeEnv: 'test' }), { client }),
      instanceId: 'sweeper-under-test',
      logger: createLogger('sweeper', { sink: (line) => logs.push(line) }),
    };
    await context.redis.flushdb();
    started = [];
  });

  beforeEach(() => {
    logs = [];
  });

  afterEach(async () => {
    await Promise.all(started.splice(0).map((module) => module.stop()));
  });

  afterAll(async () => {
    await Promise.all([context.redis.quit(), context.dataSource.destroy()]);
  });

  async function start(
    env: Readonly<Record<string, string>>,
    overrides: SweeperModuleOverrides = {},
  ): Promise<SweeperModule> {
    const module = new SweeperModule({ NODE_ENV: 'test', DATABASE_URL, REDIS_URL, ...env }, overrides);
    started.push(module);
    await module.start(context);
    return module;
  }

  it('is ready when it sweeps every network', async () => {
    const module = await start({ ENABLED_NETWORKS: TESTNET, LOCAL_EVM_PRIVATE_KEY: EVM_KEY });

    expect(module.isReady()).toBe(true);
  });

  it('is ready when there is no network to sweep', async () => {
    expect((await start({})).isReady()).toBe(true);
  });

  it.each([
    ['a network has no signing key', { ENABLED_NETWORKS: TESTNET }],
    [
      'only some networks have a signing key',
      { ENABLED_NETWORKS: `${TESTNET},${SOLANA_DEVNET}`, LOCAL_EVM_PRIVATE_KEY: EVM_KEY },
    ],
  ])('is not ready while %s', async (_, env) => {
    expect((await start(env)).isReady()).toBe(false);
  });

  it('gives its networks back when it stops', async () => {
    const env = { ENABLED_NETWORKS: TESTNET, LOCAL_EVM_PRIVATE_KEY: EVM_KEY };
    const module = await start(env);

    await module.stop();

    expect(await context.redis.exists(`zkpay:lease:sweeper:${TESTNET}`)).toBe(0);
  });

  it('refuses a network that no node is known for', () => {
    expect(() => new SweeperModule({ DATABASE_URL, REDIS_URL, ENABLED_NETWORKS: 'eip155:777' })).toThrow(
      'no provider for eip155:777',
    );
  });

  describe('with a daily limit that is worth one sweep', () => {
    const key = randomBytes(32);
    let vm: SolanaVm;
    let node: SolanaNode;

    beforeEach(async () => {
      const program = getSnapshot().schemeDeployments.find(({ caip2 }) => caip2 === SOLANA_DEVNET);
      vm = await SolanaVm.create(program?.anchor ?? '');
      vm.fundWallet((await createKeyPairSignerFromPrivateKeyBytes(key)).address);
      node = await SolanaNode.start(vm);
    });

    afterEach(async () => {
      await node.stop();
    });

    async function pay(): Promise<Address> {
      const destination = address(formatSolanaAddress(randomBytes(32)));
      const payment = await insertPayment(
        context.dataSource,
        await mintPayment({ id: SOL, network: SOLANA_DEVNET }, destination),
      );
      await vm.run([vm.transferSol(address(payment.depositAddress), 10_000_000n)]);
      await recordTransfers(context.dataSource, payment, arrivalAt(payment, { amount: '10000000' }));
      return destination;
    }

    function startSweeping(): Promise<SweeperModule> {
      const env = {
        ENABLED_NETWORKS: SOLANA_DEVNET,
        LOCAL_SOLANA_KEYPAIR_JSON: JSON.stringify([...key]),
        SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ [SOLANA_DEVNET]: '8000' }),
        RPC_CONFIG_JSON: rpcConfigOf({ [SOLANA_DEVNET]: [providerAt(node.url)] }),
      };
      return start(env);
    }

    it('remembers after a restart what it spent today', async () => {
      const patience = { timeout: 10_000 };
      const first = await pay();
      const module = await startSweeping();
      await vi.waitFor(() => {
        expect(vm.svm.getBalance(first)).toBe(9_950_000n);
      }, patience);
      await module.stop();

      const second = await pay();
      await startSweeping();
      await vi.waitFor(() => {
        expect(logs.join()).toContain('daily_gas_cap_exceeded');
      }, patience);
      expect(vm.svm.getBalance(second)).toBeNull();
    });
  });

  describe('on a mainnet', () => {
    const envOf = (network: string) => ({
      ENABLED_NETWORKS: network,
      LOCAL_EVM_PRIVATE_KEY: EVM_KEY,
      RPC_CONFIG_JSON: rpcConfigOf({ [network]: [providerAt('http://127.0.0.1:9')] }),
    });
    const env = envOf(MAINNET);

    it('refuses to start while nothing limits what sweeps cost', async () => {
      await expect(start(env)).rejects.toThrow(
        `Sweeping ${MAINNET} needs a source of prices and a daily limit in SWEEPER_DAILY_GAS_FEE_CAPS_JSON`,
      );
    });

    it('refuses to start without prices', async () => {
      await expect(start({ ...env, SWEEPER_DAILY_GAS_FEE_CAPS_JSON: DAILY_CAP })).rejects.toThrow(
        /needs a source of prices$/,
      );
    });

    it('refuses to start without a daily limit', async () => {
      await expect(start(env, { prices })).rejects.toThrow(/needs a daily limit/);
    });

    it('refuses to start before our contract is there', async () => {
      const network = 'eip155:1';
      const planned = {
        ...envOf(network),
        SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ [network]: '1000000' }),
      };

      await expect(start(planned, { prices })).rejects.toThrow(`No contract is deployed on ${network}`);
    });

    it('starts with both', async () => {
      const module = await start({ ...env, SWEEPER_DAILY_GAS_FEE_CAPS_JSON: DAILY_CAP }, { prices });

      expect(module.isReady()).toBe(true);
    });
  });
});
