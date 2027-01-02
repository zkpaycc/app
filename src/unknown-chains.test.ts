import { parseWorkerConfig } from '@app/domain';
import { MonitorModule } from '@app/monitor';
import { startWorkerProcess } from '@app/process-host';
import { RelayModule } from '@app/relay';
import { SweeperModule } from '@app/sweeper';
import { getSnapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/chains/evm';
import { buildDeployFactoryTx } from '@zkpay/chains/evm/sweep';
import { parseEther, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startAnvil, type Anvil } from '../test/anvil.js';
import { DASHBOARD_ORIGIN, bodyOf, startApi, type TestApi } from '../test/api.js';
import { eventually } from '../test/eventually.js';
import {
  INVENTED_COIN,
  INVENTED_NETWORK,
  INVENTED_RECORDS,
  InventedChain,
  addInventedFamily,
  inventedAddressOf,
  mintInventedId,
} from '../test/invented-family.js';
import { providerAt, rpcConfigOf } from '../test/provider-at.js';
import { withNetworks, withOpenNetworks, type NetworkRecords } from '../test/registry.js';
import { startWebhookReceiver, type WebhookReceiver } from '../test/webhook-receiver.js';

const CHAIN_ID = 777_777;
const EVM_NETWORK = `eip155:${String(CHAIN_ID)}`;
const OPERATOR_KEY = generatePrivateKey();
const OPERATOR = privateKeyToAddress(OPERATOR_KEY);

const EVM_RECORDS: NetworkRecords = {
  network: {
    caip2: EVM_NETWORK,
    family: 'eip155',
    networkRef: '0x0bde31',
    name: 'Unknown EVM chain',
    slug: 'unknown-evm-chain',
    testnet: true,
    finality: { kind: 'depth', value: 0, reorgWindow: 16 },
    capabilities: {},
    explorers: [{ base: 'https://unknown.example', tx: '/{hash}', address: '/{address}' }],
  },
  deployment: {
    caip2: EVM_NETWORK,
    scheme: 'eip155/1',
    status: 'active',
    anchor: schemeConstants().factory,
    treasury: schemeConstants().treasury,
    deployTx: `0x${'11'.repeat(32)}`,
    deployBlock: 1,
  },
  coin: {
    id: `${EVM_NETWORK}/slip44:60`,
    network: EVM_NETWORK,
    symbol: 'ETH',
    name: 'Ether',
    decimals: 18,
    standard: 'native',
    contract: null,
    sweepThreshold: parseEther('0.001').toString(10),
  },
};

interface Payment {
  readonly id: string;
  readonly deposit_address: Address;
}

describe('chains that this code has never seen', () => {
  const resources = new AsyncDisposableStack();
  const inventedChain = new InventedChain();
  let anvil: Anvil;
  let payer: Address;
  let api: TestApi;
  let receiver: WebhookReceiver;

  beforeAll(async () => {
    receiver = resources.adopt(await startWebhookReceiver(), (started) => started.close());
    anvil = await startAnvil(resources, '--chain-id', String(CHAIN_ID));
    [payer] = (await anvil.client.getAddresses()) as [Address];
    await anvil.client.sendTransaction({
      ...buildDeployFactoryTx(payer),
      account: payer,
      chain: null,
    });
    await anvil.client.setBalance({ address: OPERATOR, value: parseEther('1') });
    addInventedFamily(resources, inventedChain);

    const settings = {
      RPC_CONFIG_JSON: rpcConfigOf({
        [EVM_NETWORK]: [providerAt(anvil.url)],
        [INVENTED_NETWORK]: [providerAt('https://invented.example')],
      }),
    };
    const registry = withNetworks(withOpenNetworks(getSnapshot(), []), [
      EVM_RECORDS,
      INVENTED_RECORDS,
    ]);
    api = resources.adopt(await startApi(settings, registry), (started) => started.close());
    await startWorkers(settings);
  });

  afterAll(() => resources.disposeAsync());

  async function startWorkers(settings: Readonly<Record<string, string>>): Promise<void> {
    const { DATABASE_URL, REDIS_URL, REGISTRY_OVERRIDE_PATH } = api.runtime.config;
    const env = {
      ...settings,
      NODE_ENV: 'test',
      PROBE_PORT: '0',
      DATABASE_URL,
      REDIS_URL,
      REGISTRY_OVERRIDE_PATH,
      SWEEPER_POLL_MS: '500',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      LOCAL_EVM_PRIVATE_KEY: OPERATOR_KEY,
      LOCAL_INVENTED_PRIVATE_KEY: OPERATOR_KEY,
      LOCAL_WEBHOOK_PRIVATE_KEYS: OPERATOR_KEY,
    };
    for (const module of [new MonitorModule(env), new SweeperModule(env), new RelayModule(env)]) {
      const started = await startWorkerProcess(parseWorkerConfig(env), [module]);
      resources.defer(() => started.shutdown());
    }
  }

  function waitUntilForwarded(id: string): Promise<unknown> {
    return eventually(
      async () => {
        const payment = await bodyOf(api.anonymous.get(`/v2/payments/${id}`), 200);
        expect(payment).toMatchObject({ status: 'paid', settlement_status: 'forwarded' });
        return payment;
      },
      { timeout: 25_000, interval: 200 },
    );
  }

  it.concurrent('serves an EVM chain after a registry entry and a node', async () => {
    const destination = privateKeyToAddress(generatePrivateKey());
    const price = parseEther('1');
    const { id, deposit_address: deposit } = await bodyOf<Payment>(
      api.anonymous.post('/v2/payments', {
        network: EVM_NETWORK,
        asset: 'ETH',
        amount: price.toString(10),
        destination,
      }),
      201,
    );

    await anvil.client.sendTransaction({ account: payer, to: deposit, value: price, chain: null });

    await waitUntilForwarded(id);
    expect(await anvil.client.getBalance({ address: destination })).toBe(parseEther('0.995'));
  });

  it.concurrent('serves a chain of a new family after an adapter in each package', async () => {
    const id = mintInventedId(50_000n);
    const payment = await bodyOf<Payment>(
      api.anonymous.post('/v2/payments', { id, webhook_url: receiver.url }),
      201,
    );
    expect(payment).toMatchObject({
      network: INVENTED_NETWORK,
      asset: INVENTED_COIN,
      warnings: [{ code: 'invented_warning' }],
    });

    const txHash = inventedChain.pay(payment.deposit_address, 50_000n);

    expect(await waitUntilForwarded(id)).toMatchObject({
      transfers: [{ tx_hash: txHash, amount: '50000' }],
      settlements: [
        { merchant_amount: '49750', fee_amount: '250', swept_by: `${INVENTED_NETWORK}:${inventedAddressOf(OPERATOR)}` },
      ],
    });
    await eventually(() => {
      const types = receiver.received
        .filter(({ headers }) => headers['x-zkpay-probe'] !== '1')
        .map(({ body }) => JSON.parse(body.toString()) as { type: string; data: { payment?: { id: string } } })
        .filter(({ data }) => data.payment?.id === id)
        .map(({ type }) => type);
      expect(types).toContain('payment.confirmed');
    });
  });

  it('signs in with a wallet of the new family', async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const address = inventedAddressOf(wallet.address);
    const { nonce, text } = await bodyOf<{ nonce: string; text: string }>(
      api
        .withHeaders({ Origin: DASHBOARD_ORIGIN })
        .get(`/v2/auth/nonce?family=invented&address=${address.toUpperCase()}`),
      200,
    );

    const session = await bodyOf(
      api.anonymous.post('/v2/auth/session', {
        family: 'invented',
        nonce,
        signature: await wallet.signMessage({ message: text }),
      }),
      200,
    );

    expect(session).toMatchObject({ account: `${INVENTED_NETWORK}:${address}` });
  });
});
