import { randomBytes } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import { createLogger } from '@app/domain';
import type { ModuleContext } from '@app/process-host';
import { address, createKeyPairSignerFromPrivateKeyBytes, type Address } from '@solana/kit';
import { createRegistryClient, getSnapshot, type Snapshot } from '@zkpay/registry';
import { formatSolanaAddress } from '@zkpay/sdk/solana';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { arrivalAt, insertPayment, mintPayment, recordTransfers } from '../../../test/payments.js';
import { providerAt, rpcConfigOf } from '../../../test/provider-at.js';
import { withOpenNetworks } from '../../../test/registry.js';
import { SolanaNode } from '../../../test/solana/solana-node.js';
import { SolanaVm } from '../../../test/solana/solana-vm.js';
import { DATABASE_URL, REDIS_URL, openEmptyDatabase } from '../../../test/stores.js';
import { DualSourcePriceReader } from './core/economics.js';
import { SweeperModule, type SweeperModuleOverrides } from './sweeper-module.js';

const EVM_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TESTNET = 'eip155:84532';
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOL = `${SOLANA_DEVNET}/slip44:501`;
const MAINNET = 'eip155:8453';
const NO_NODE = 'http://127.0.0.1:9';
const DAILY_CAP = JSON.stringify({ [MAINNET]: '1000000' });
const prices = new DualSourcePriceReader({
  primary: () => Promise.resolve(null),
  secondary: () => Promise.resolve(null),
});

const leaseOf = (network: string): string => `zkpay:lease:sweeper:${network}`;

/** Has a contract on the mainnet, where none is deployed yet. */
function registryOpenOn(networks: readonly string[]): Snapshot {
  const snapshot = getSnapshot();
  const onTestnet = snapshot.schemeDeployments.find(({ caip2 }) => caip2 === TESTNET);
  const schemeDeployments = snapshot.schemeDeployments.map((deployment) =>
    deployment.caip2 === MAINNET ? { ...deployment, ...onTestnet, caip2: MAINNET } : deployment,
  );
  return withOpenNetworks({ ...snapshot, schemeDeployments }, networks);
}

describe('SweeperModule', () => {
  let context: Omit<ModuleContext, 'registry'>;
  let started: SweeperModule[];
  let logs: string[];

  beforeAll(async () => {
    context = {
      dataSource: await openEmptyDatabase(),
      redis: new Redis(REDIS_URL),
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
    networks: readonly string[],
    env: Readonly<Record<string, string>> = {},
    overrides: SweeperModuleOverrides = {},
  ): Promise<SweeperModule> {
    const settings = {
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      RPC_CONFIG_JSON: rpcConfigOf(
        Object.fromEntries(networks.map((network) => [network, [providerAt(NO_NODE)]])),
      ),
      ...env,
    };
    const module = new SweeperModule(settings, overrides);
    started.push(module);
    const client = createRegistryClient(registryOpenOn(networks));
    await module.start({ ...context, registry: Object.assign(new RegistryProvider(), { client }) });
    return module;
  }

  it('sweeps the networks that the registry has open, and no other', async () => {
    const RPC_CONFIG_JSON = rpcConfigOf({
      [TESTNET]: [providerAt(NO_NODE)],
      [SOLANA_DEVNET]: [providerAt(NO_NODE)],
    });

    const module = await start([TESTNET], { RPC_CONFIG_JSON, LOCAL_EVM_PRIVATE_KEY: EVM_KEY });

    expect(module.isReady()).toBe(true);
    await eventually(async () => {
      expect(await context.redis.keys(leaseOf('*'))).toEqual([leaseOf(TESTNET)]);
    });
  });

  it('is not ready before it has started', () => {
    expect(new SweeperModule({ DATABASE_URL, REDIS_URL }).isReady()).toBe(false);
  });

  it('is ready when there is no network to sweep', async () => {
    expect((await start([], { RPC_CONFIG_JSON: '' })).isReady()).toBe(true);
  });

  it.each([
    ['a network has no signing key', [TESTNET], {}],
    [
      'only some networks have a signing key',
      [TESTNET, SOLANA_DEVNET],
      { LOCAL_EVM_PRIVATE_KEY: EVM_KEY },
    ],
  ])('is not ready while %s', async (_, networks, env) => {
    expect((await start(networks, env)).isReady()).toBe(false);
  });

  it('gives its networks back when it stops', async () => {
    const module = await start([TESTNET], { LOCAL_EVM_PRIVATE_KEY: EVM_KEY });

    await module.stop();

    expect(await context.redis.exists(leaseOf(TESTNET))).toBe(0);
  });

  it('does not start while an open network has no node', async () => {
    const RPC_CONFIG_JSON = rpcConfigOf({ [TESTNET]: [providerAt(NO_NODE)] });

    await expect(start([TESTNET, SOLANA_DEVNET], { RPC_CONFIG_JSON })).rejects.toThrow(
      `Config error: no provider for ${SOLANA_DEVNET}`,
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
        LOCAL_SOLANA_KEYPAIR_JSON: JSON.stringify([...key]),
        SWEEPER_DAILY_GAS_FEE_CAPS_JSON: JSON.stringify({ [SOLANA_DEVNET]: '8000' }),
        RPC_CONFIG_JSON: rpcConfigOf({ [SOLANA_DEVNET]: [providerAt(node.url)] }),
      };
      return start([SOLANA_DEVNET], env);
    }

    it('remembers after a restart what it spent today', async () => {
      const first = await pay();
      const module = await startSweeping();
      await eventually(() => {
        expect(vm.svm.getBalance(first)).toBe(9_950_000n);
      });
      await module.stop();

      const second = await pay();
      await startSweeping();
      await eventually(() => {
        expect(logs.join()).toContain('daily_gas_cap_exceeded');
      });
      expect(vm.svm.getBalance(second)).toBeNull();
    });
  });

  describe('on a mainnet', () => {
    const startWith = (
      env: Readonly<Record<string, string>>,
      overrides?: SweeperModuleOverrides,
    ): Promise<SweeperModule> =>
      start([MAINNET], { LOCAL_EVM_PRIVATE_KEY: EVM_KEY, ...env }, overrides);

    it('refuses to start while nothing limits what sweeps cost', async () => {
      await expect(startWith({})).rejects.toThrow(
        `Sweeping ${MAINNET} needs a source of prices and a daily limit in SWEEPER_DAILY_GAS_FEE_CAPS_JSON`,
      );
    });

    it('refuses to start without prices', async () => {
      await expect(startWith({ SWEEPER_DAILY_GAS_FEE_CAPS_JSON: DAILY_CAP })).rejects.toThrow(
        /needs a source of prices$/,
      );
    });

    it('refuses to start without a daily limit', async () => {
      await expect(startWith({}, { prices })).rejects.toThrow(/needs a daily limit/);
    });

    it('starts with both', async () => {
      const module = await startWith({ SWEEPER_DAILY_GAS_FEE_CAPS_JSON: DAILY_CAP }, { prices });

      expect(module.isReady()).toBe(true);
    });
  });
});
