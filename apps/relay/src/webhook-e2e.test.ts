import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { listServedNetworks } from '@app/chain';
import {
  EventEntity,
  PaymentEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  wakeRelay,
} from '@app/db';
import { generateEventId, projectPayment } from '@app/domain';
import type { RelayModule } from '@app/relay';
import {
  SdkConfigError,
  WebhookVerificationError,
  createZkpay,
  type ZkpayClient,
} from '@zkpay/sdk';
import { verifyWebhook } from '@zkpay/sdk/webhooks';
import type { Snapshot } from '@zkpay/registry';
import { encodeEventTopics, erc20Abi, numberToHex } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type TestApi,
  type TestMerchant,
} from '../../../test/api.js';
import { eventually } from '../../../test/eventually.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { insertPayment } from '../../../test/payments.js';
import { providerAt } from '../../../test/provider-at.js';
import { startRelay } from '../../../test/relay.js';
import { startWebhookReceiver, type ReceivedWebhook, type WebhookReceiver } from '../../../test/webhook-receiver.js';
import { insertEndpoint } from '../../../test/webhooks.js';

const NETWORK = 'eip155:84532';
const USDC_CONTRACT = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const USDC = `${NETWORK}/erc20:${USDC_CONTRACT}`;
const SENDER = '0x2222222222222222222222222222222222222222';
const ROTATED_WALLET = '0x3333333333333333333333333333333333333333';
const SIGNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SIGNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function paymentEventData(options: {
  readonly payment: PaymentEntity;
  readonly depositAddress?: string;
  readonly txHash: string;
  readonly amount: string;
  readonly blockNumber: string;
  readonly transferStatus: 'detected' | 'confirmed';
  readonly kind?: 'transfer' | 'settlement' | undefined;
}) {
  const {
    payment: row,
    depositAddress,
    txHash,
    amount,
    blockNumber,
    transferStatus,
    kind = 'transfer',
  } = options;
  const projected = projectPayment(row, []);
  const payment = {
    ...projected,
    ...(depositAddress !== undefined && { deposit_address: depositAddress }),
    status: transferStatus === 'confirmed' ? 'paid' : 'seen',
    amount_status: transferStatus === 'confirmed' ? 'paid' : 'waiting',
    settlement_status: kind === 'settlement' ? 'forwarded' : 'none',
    received: {
      confirmed: transferStatus === 'confirmed' ? amount : '0',
      pending: transferStatus === 'detected' ? amount : '0',
    },
  };
  if (kind === 'settlement') {
    return {
      payment,
      settlement: {
        network: NETWORK,
        tx_hash: txHash,
        asset: USDC,
        merchant_amount: amount,
        fee_amount: '0',
        kind: 'swept',
        swept_by: `${NETWORK}:${SENDER}`,
        block_time: '2026-01-01T00:00:00Z',
      },
    };
  }
  return {
    payment,
    transfer: {
      network: NETWORK,
      tx_hash: txHash,
      source: 'log:0',
      asset: USDC,
      amount,
      from: `${NETWORK}:${SENDER}`,
      status: transferStatus,
      block_number: blockNumber,
      block_time: '2026-01-01T00:00:00Z',
      match: 'expected',
    },
  };
}

describe('webhooks from the API to the receiver', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let rpc: JsonRpcTestServer;
  let relay: RelayModule | undefined;
  let receivers: WebhookReceiver[];
  let rawServers: Server[];

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    receivers = [];
    rawServers = [];
    rpc = await startJsonRpcServer();
    await api.dataSource.query('TRUNCATE events, webhook_endpoints, payments CASCADE');
    await api.redis.flushdb();
    merchant = await api.openMerchant();
    await api.dataSource.query('UPDATE events SET fanned_out_at = now() WHERE fanned_out_at IS NULL');
  });

  afterEach(async () => {
    await relay?.stop();
    relay = undefined;
    rpc.close();
    await Promise.all(receivers.map((r) => r.close()));
    await Promise.all(
      rawServers.map((s) => {
        s.closeAllConnections();
        return new Promise((resolve) => s.close(resolve));
      }),
    );
  });

  afterAll(async () => {
    await api.close();
  });

  async function openReceiver(): Promise<WebhookReceiver> {
    const r = await startWebhookReceiver();
    receivers.push(r);
    return r;
  }

  async function bootRelay(extraEnv: Readonly<Record<string, string>> = {}): Promise<RelayModule> {
    const served = listServedNetworks(api.runtime.registry.client);
    const networks = Object.fromEntries(
      served.map(({ caip2, family }) => [
        caip2,
        [family === 'sui' ? { name: 'sui-test', url: rpc.url, transport: 'grpc' } : providerAt(rpc.url)],
      ]),
    );
    const rpcConfig = JSON.stringify({ networks });
    relay = await startRelay({
      dataSource: api.dataSource,
      redis: api.redis,
      registry: api.runtime.registry,
      env: {
        LOCAL_WEBHOOK_PRIVATE_KEYS: SIGNER_KEY,
        RPC_CONFIG_JSON: rpcConfig,
        RELAY_POLL_MS: '100',
        RELAY_SIGNATURES_PER_SECOND: '200',
        ...extraEnv,
      },
    });
    await eventually(() => {
      expect(relay?.isReady()).toBe(true);
    });
    return relay;
  }

  async function registerMerchantEndpoint(url: string): Promise<string> {
    const body = { url };
    const signed = await merchant.owner.sign('webhook_endpoint.create', body);
    const created = await bodyOf<{ id: string }>(
      merchant.owner.post('/v2/webhook-endpoints', { ...body, ...signed }),
      201,
    );
    return created.id;
  }

  async function enqueuePaymentEvent(
    type: string,
    txHash: string,
    opts: {
      readonly amount?: string;
      readonly blockNumber?: string;
      readonly transferStatus?: 'detected' | 'confirmed';
      readonly kind?: 'transfer' | 'settlement' | undefined;
      readonly merchantId?: string | null;
      readonly digest?: Buffer;
      readonly depositAddress?: string;
      readonly destination?: string;
      readonly paymentId?: string;
    } = {},
  ): Promise<EventEntity> {
    const payment =
      opts.digest !== undefined
        ? await api.dataSource.manager.findOneByOrFail(PaymentEntity, { digest: opts.digest })
        : await insertPayment(api.dataSource, {
            merchantId: opts.merchantId === undefined ? merchant.id : opts.merchantId,
          });
    const id = generateEventId();
    const data = paymentEventData({
      payment,
      ...(opts.depositAddress !== undefined && { depositAddress: opts.depositAddress }),
      txHash,
      amount: opts.amount ?? '25000000',
      blockNumber: opts.blockNumber ?? '100',
      transferStatus: opts.transferStatus ?? 'confirmed',
      kind: opts.kind,
    });
    const repo = api.dataSource.getRepository(EventEntity);
    await repo.insert({
      id,
      type,
      digest: payment.digest,
      merchantId: payment.merchantId,
      livemode: false,
      dedupeKey: id,
      data: data as EventEntity['data'],
    });
    await wakeRelay(api.dataSource.manager);
    return repo.findOneByOrFail({ id });
  }

  function configureValidTransferRpc(
    txHash: string,
    depositAddress: string,
    amount: bigint,
    blockNumberHex: string,
    headBlockHex: string,
  ): void {
    const log = {
      address: USDC_CONTRACT.toLowerCase(),
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: SENDER, to: depositAddress as `0x${string}` },
      }),
      data: numberToHex(amount, { size: 32 }),
    };
    rpc.answers = {
      eth_chainId: { result: '0x14a34' },
      eth_getTransactionReceipt: {
        result: { transactionHash: txHash, blockNumber: blockNumberHex, status: '0x1', logs: [log] },
      },
      eth_getTransactionByHash: {
        result: { hash: txHash, from: SENDER, to: USDC_CONTRACT, value: '0x0' },
      },
      eth_blockNumber: { result: headBlockHex },
    };
  }

  describe('a payment that the chain confirms', () => {
    it('reaches the endpoint with a signature that the SDK accepts, after 100 confirmations', async () => {
      const receiver = await openReceiver();
      await bootRelay();
      await registerMerchantEndpoint(receiver.url);
      expect(receiver.received).toHaveLength(1);

      const created = await bodyOf<{ digest: string; id: string }>(
        merchant.testKey.post('/v2/payments', {
          network: 'base-sepolia',
          asset: 'USDC',
          amount: '25000000',
        }),
        201,
      );
      const payment = await api.dataSource.manager.findOneByOrFail(PaymentEntity, {
        digest: Buffer.from(created.digest, 'hex'),
      });
      const txHash = `0x${'11'.repeat(32)}`;
      configureValidTransferRpc(txHash, payment.depositAddress, 25_000_000n, '0x64', '0xc8');

      const event = await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
        amount: '25000000',
        blockNumber: '100',
      });

      await eventually(() => {
        expect(receiver.received).toHaveLength(2);
      });
      const delivered = receiver.received[1];
      if (delivered === undefined) throw new Error('expected delivered webhook');

      const paymentId = created.id;
      const parsed = JSON.parse(delivered.body.toString()) as { id: string; type: string; data: { payment: { id: string } } };
      expect(parsed.id).toBe(event.id);
      expect(parsed.type).toBe('payment.confirmed');
      const verified = await verifyWebhook(delivered.body, delivered.headers, {
        signers: [SIGNER],
        isMyPayment: (id) => id === paymentId,
      });
      expect(verified.event.id).toBe(event.id);
    });
  });

  describe('a payment that the chain does not confirm', () => {
    it('sends nothing for a missing, reverted or different transaction, and the endpoint stays healthy', async () => {
      const receiver = await openReceiver();
      await bootRelay();
      const endpointId = await registerMerchantEndpoint(receiver.url);
      const payment = await insertPayment(api.dataSource, { merchantId: merchant.id });

      const missingTx = `0x${'22'.repeat(32)}`;
      rpc.answers = {
        eth_chainId: { result: '0x14a34' },
        eth_getTransactionReceipt: { result: null },
        eth_blockNumber: { result: '0x69' },
      };
      const evMissing = await enqueuePaymentEvent('payment.seen', missingTx, {
        digest: payment.digest,
        transferStatus: 'detected',
        blockNumber: '100',
      });
      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: evMissing.seq,
          endpointId,
        });
        expect(d).toMatchObject({
          status: 'failed',
          nextAttemptAt: null,
          attemptLog: [expect.objectContaining({ error: 'onchain_invalid:tx_not_found' })],
        });
      });

      const revertedTx = `0x${'33'.repeat(32)}`;
      rpc.answers = {
        eth_chainId: { result: '0x14a34' },
        eth_getTransactionReceipt: {
          result: { transactionHash: revertedTx, blockNumber: '0x64', status: '0x0', logs: [] },
        },
        eth_getTransactionByHash: { result: null },
        eth_blockNumber: { result: '0xc8' },
      };
      const evReverted = await enqueuePaymentEvent('payment.confirmed', revertedTx, {
        digest: payment.digest,
        blockNumber: '100',
      });
      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: evReverted.seq,
          endpointId,
        });
        expect(d).toMatchObject({
          status: 'failed',
          attemptLog: [expect.objectContaining({ error: 'onchain_invalid:tx_failed' })],
        });
      });

      const mismatchTx = `0x${'44'.repeat(32)}`;
      configureValidTransferRpc(mismatchTx, payment.depositAddress, 100n, '0x64', '0xc8');
      const evMismatch = await enqueuePaymentEvent('payment.confirmed', mismatchTx, {
        digest: payment.digest,
        amount: '25000000',
        blockNumber: '100',
      });
      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: evMismatch.seq,
          endpointId,
        });
        expect(d).toMatchObject({
          status: 'failed',
          attemptLog: [expect.objectContaining({ error: 'onchain_invalid:transfer_mismatch' })],
        });
      });

      expect(receiver.received).toHaveLength(1);
      const endpoint = await api.dataSource.manager.findOneByOrFail(WebhookEndpointEntity, {
        id: endpointId,
      });
      expect(endpoint).toMatchObject({ status: 'active', failingSince: null });
    });

    it('waits while the RPC node is behind, then sends, and the endpoint stays healthy', async () => {
      const receiver = await openReceiver();
      await bootRelay();
      const endpointId = await registerMerchantEndpoint(receiver.url);
      const payment = await insertPayment(api.dataSource, { merchantId: merchant.id });
      const txHash = `0x${'55'.repeat(32)}`;

      configureValidTransferRpc(txHash, payment.depositAddress, 25_000_000n, '0x64', '0x66');
      const event = await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
        blockNumber: '100',
      });

      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: event.seq,
          endpointId,
        });
        expect(d).toMatchObject({
          status: 'retrying',
          attemptLog: [expect.objectContaining({ error: 'onchain_unavailable:not_yet_finalized' })],
        });
      });
      expect(receiver.received).toHaveLength(1);
      expect(
        await api.dataSource.manager.findOneByOrFail(WebhookEndpointEntity, { id: endpointId }),
      ).toMatchObject({ status: 'active', failingSince: null });

      configureValidTransferRpc(txHash, payment.depositAddress, 25_000_000n, '0x64', '0xc8');
      await api.dataSource.query(
        `UPDATE webhook_deliveries SET next_attempt_at = now() WHERE event_seq = $1`,
        [event.seq],
      );

      await eventually(() => {
        expect(receiver.received).toHaveLength(2);
      });
    });
  });

  describe('an endpoint that fails', () => {
    it('gives up on a receiver that never finishes its answer', async () => {
      const slowloris = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
      });
      rawServers.push(slowloris);
      await once(slowloris.listen(0, '127.0.0.1'), 'listening');
      const slowlorisUrl = `http://127.0.0.1:${String((slowloris.address() as AddressInfo).port)}/hook`;

      await bootRelay({ RELAY_HTTP_TIMEOUT_MS: '1000' });
      const endpoint = await insertEndpoint(api.dataSource, {
        merchantId: merchant.id,
        url: slowlorisUrl,
      });

      const txHash = `0x${'66'.repeat(32)}`;
      const payment = await insertPayment(api.dataSource, { merchantId: merchant.id });
      configureValidTransferRpc(txHash, payment.depositAddress, 25_000_000n, '0x64', '0xc8');
      const event = await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
      });

      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: event.seq,
          endpointId: endpoint.id,
        });
        expect(d).toMatchObject({
          status: 'retrying',
          attemptLog: [expect.objectContaining({ error: 'timeout' })],
        });
      });
    });

    it('gets one try per event after all attempts failed, and all of them again after it answers', async () => {
      const receiver = await openReceiver();
      await bootRelay({ RELAY_MAX_ATTEMPTS: '3' });
      const endpointId = await registerMerchantEndpoint(receiver.url);

      receiver.answerWith(500);
      const payment = await insertPayment(api.dataSource, { merchantId: merchant.id });
      const txHash = `0x${'77'.repeat(32)}`;
      configureValidTransferRpc(txHash, payment.depositAddress, 25_000_000n, '0x64', '0xc8');

      const first = await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
      });

      for (let expectedAttempts = 1; expectedAttempts <= 3; expectedAttempts += 1) {
        await eventually(async () => {
          const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
            eventSeq: first.seq,
            endpointId,
          });
          expect(d?.attemptLog).toHaveLength(expectedAttempts);
        });
        if (expectedAttempts < 3) {
          await api.dataSource.query(
            `UPDATE webhook_deliveries SET next_attempt_at = now() WHERE event_seq = $1`,
            [first.seq],
          );
        }
      }

      expect(
        await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: first.seq,
          endpointId,
        }),
      ).toMatchObject({ status: 'failed', nextAttemptAt: null, attempts: 3 });
      expect(
        await api.dataSource.manager.findOneBy(WebhookEndpointEntity, { id: endpointId }),
      ).toMatchObject({ status: 'failing' });

      const second = await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
      });
      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: second.seq,
          endpointId,
        });
        expect(d).toMatchObject({ status: 'failed', nextAttemptAt: null, attempts: 1 });
      });

      receiver.answerWith(204);
      const third = await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
      });
      await eventually(async () => {
        const d = await api.dataSource.manager.findOneBy(WebhookDeliveryEntity, {
          eventSeq: third.seq,
          endpointId,
        });
        expect(d).toMatchObject({ status: 'delivered', attempts: 1 });
      });
      expect(
        await api.dataSource.manager.findOneBy(WebhookEndpointEntity, { id: endpointId }),
      ).toMatchObject({ status: 'active', failingSince: null });
    });

    it('cannot be registered while it does not answer the ping (422 endpoint_unreachable)', async () => {
      const hanging = await openReceiver();
      hanging.answerWith(null);
      await bootRelay({ RELAY_HTTP_TIMEOUT_MS: '1000' });

      const body = { url: hanging.url };
      const signed = await merchant.owner.sign('webhook_endpoint.create', body);
      const refusal = await refusalOf(
        merchant.owner.post('/v2/webhook-endpoints', { ...body, ...signed }),
        422,
      );
      expect(refusal.code).toBe('endpoint_unreachable');
      expect(
        await api.dataSource.manager.countBy(WebhookEndpointEntity, {
          merchantId: merchant.id,
          deletedAt: (await import('typeorm')).IsNull(),
        }),
      ).toBe(0);
    }, 15_000);
  });

  describe('many receivers at once', () => {
    it('sends 60 webhooks to endpoints that answer in time, while others fail', async () => {
      const hangingReceiver = await openReceiver();
      hangingReceiver.answerWith(null);
      const errorReceiver = await openReceiver();
      errorReceiver.answerWith(500);
      const failingInlineReceiver = await openReceiver();
      failingInlineReceiver.answerWith(500);

      const healthyReceivers = await Promise.all(Array.from({ length: 10 }, () => openReceiver()));

      const badMerchant = await api.openMerchant();
      for (let i = 0; i < 30; i += 1) {
        await insertEndpoint(api.dataSource, {
          merchantId: badMerchant.id,
          url: hangingReceiver.url,
        });
        await insertEndpoint(api.dataSource, {
          merchantId: badMerchant.id,
          url: errorReceiver.url,
        });
      }

      const badInlinePayments = await Promise.all(
        Array.from({ length: 30 }, async () => {
          const p = await insertPayment(api.dataSource, { merchantId: null });
          await insertEndpoint(api.dataSource, {
            merchantId: null,
            paymentDigest: p.digest,
            url: failingInlineReceiver.url,
          });
          return p;
        }),
      );

      const healthyMerchants = await Promise.all(
        healthyReceivers.map(async (r) => {
          const m = await api.openMerchant();
          await insertEndpoint(api.dataSource, { merchantId: m.id, url: r.url });
          return { merchant: m, receiver: r };
        }),
      );

      await api.dataSource.query('UPDATE events SET fanned_out_at = now() WHERE fanned_out_at IS NULL');
      await bootRelay({
        RELAY_HTTP_TIMEOUT_MS: '1500',
        RELAY_SIGNATURES_PER_SECOND: '300',
      });

      const badTxHash = `0x${'88'.repeat(32)}`;
      const badPayment = await insertPayment(api.dataSource, { merchantId: badMerchant.id });
      const sharedDeposit = badPayment.depositAddress;
      configureValidTransferRpc(badTxHash, sharedDeposit, 25_000_000n, '0x64', '0xc8');

      for (let i = 0; i < 3; i += 1) {
        await enqueuePaymentEvent('payment.confirmed', badTxHash, {
          digest: badPayment.digest,
          depositAddress: sharedDeposit,
        });
      }
      for (const p of badInlinePayments) {
        await enqueuePaymentEvent('payment.confirmed', badTxHash, {
          digest: p.digest,
          depositAddress: sharedDeposit,
        });
      }

      await eventually(() => {
        expect(hangingReceiver.received.length).toBeGreaterThan(0);
        expect(errorReceiver.received.length).toBeGreaterThan(0);
        expect(failingInlineReceiver.received.length).toBeGreaterThan(0);
      });

      const healthyStartMs = performance.now();
      for (const { merchant: m } of healthyMerchants) {
        const p = await insertPayment(api.dataSource, { merchantId: m.id });
        for (let i = 0; i < 6; i += 1) {
          await enqueuePaymentEvent('payment.confirmed', badTxHash, {
            digest: p.digest,
            depositAddress: sharedDeposit,
          });
        }
      }

      await eventually(
        () => {
          const totalHealthy = healthyReceivers.reduce((sum, r) => sum + r.received.length, 0);
          expect(totalHealthy).toBe(60);
        },
        { timeout: 10_000 },
      );
      const healthyElapsedMs = performance.now() - healthyStartMs;
      expect(healthyElapsedMs).toBeLessThan(8_000);

      const isolatedInline = await api.dataSource
        .getRepository(WebhookEndpointEntity)
        .createQueryBuilder('w')
        .where('w.merchant_id IS NULL AND w.failing_since IS NOT NULL')
        .getCount();
      expect(isolatedInline).toBeGreaterThan(0);

      await relay?.stop();
      relay = undefined;
    }, 30_000);

    it('asks the chain once for several events of the same transaction', async () => {
      const receiver = await openReceiver();
      await insertEndpoint(api.dataSource, { merchantId: merchant.id, url: receiver.url });
      await api.dataSource.query('UPDATE events SET fanned_out_at = now() WHERE fanned_out_at IS NULL');
      await bootRelay();

      const txHash = `0x${'77'.repeat(32)}`;
      const payment = await insertPayment(api.dataSource, { merchantId: merchant.id });
      configureValidTransferRpc(txHash, payment.depositAddress, 25_000_000n, '0x64', '0xc8');

      await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
        depositAddress: payment.depositAddress,
      });
      await eventually(() => {
        expect(receiver.received).toHaveLength(1);
      });
      const receiptCallsAfterFirst = rpc.requests.filter(
        ({ method }) => method === 'eth_getTransactionReceipt',
      ).length;
      expect(receiptCallsAfterFirst).toBe(1);

      await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: payment.digest,
        depositAddress: payment.depositAddress,
      });
      await eventually(() => {
        expect(receiver.received).toHaveLength(2);
      });
      const receiptCallsAfterSecond = rpc.requests.filter(
        ({ method }) => method === 'eth_getTransactionReceipt',
      ).length;
      expect(receiptCallsAfterSecond).toBe(1);
    });
  });

  describe('SDK end-to-end: account destinations and per-payment webhook overrides', () => {
    function apiBaseUrl(): string {
      const address = api.app.getHttpServer().address() as AddressInfo;
      return `http://127.0.0.1:${String(address.port)}`;
    }

    async function createSdkClient(apiKey?: string): Promise<ZkpayClient> {
      const baseUrl = apiBaseUrl();
      const response = await fetch(`${baseUrl}/v2/registry`);
      if (!response.ok) {
        throw new Error(`Expected registry 200, got ${String(response.status)}`);
      }
      const snapshot = (await response.json()) as Snapshot;
      return createZkpay({
        ...(apiKey !== undefined && { apiKey }),
        baseUrl,
        snapshot,
        webhookSigners: [SIGNER],
      });
    }

    function deliveredEventsOf(
      receiver: WebhookReceiver,
      eventType: string,
      paymentId?: string,
    ): ReceivedWebhook[] {
      return receiver.received.filter((entry) => {
        if (typeof entry.headers['webhook-id'] !== 'string') return false;
        const parsed = JSON.parse(entry.body.toString()) as {
          type?: string;
          data?: { payment?: { id?: string } };
        };
        if (parsed.type !== eventType) return false;
        return paymentId === undefined || parsed.data?.payment?.id === paymentId;
      });
    }

    async function rotateActiveDestination(destination: string): Promise<void> {
      const params = { networks: ['base-sepolia'], destination };
      const signed = await merchant.owner.sign('destination.set', params);
      await bodyOf(merchant.owner.post('/v2/destinations', { ...params, ...signed }), 201);
      await wakeRelay(api.dataSource.manager);
    }

    it('delivers payment events only to createPayment webhookUrl while destination.changed goes only to dashboard endpoints', async () => {
      const dashboardReceiver = await openReceiver();
      const overrideReceiver = await openReceiver();
      await bootRelay();
      await registerMerchantEndpoint(dashboardReceiver.url);

      const zkpay = await createSdkClient(merchant.testApiKey);
      const { payment } = await zkpay.createPayment({
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '25000000',
        webhookUrl: overrideReceiver.url,
      });

      const txHash = `0x${'a1'.repeat(32)}`;
      configureValidTransferRpc(txHash, payment.deposit_address, 25_000_000n, '0x64', '0xc8');
      await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: Buffer.from(payment.digest, 'hex'),
        amount: '25000000',
        blockNumber: '100',
      });

      await eventually(() => {
        expect(deliveredEventsOf(overrideReceiver, 'payment.confirmed', payment.id)).toHaveLength(1);
      });
      const delivered = deliveredEventsOf(overrideReceiver, 'payment.confirmed', payment.id)[0];
      if (delivered === undefined) throw new Error('expected override payment.confirmed');
      const verified = await zkpay.verifyWebhook(delivered.body, delivered.headers, {
        isMyPayment: (id) => id === payment.id,
        expectedMerchantId: merchant.id,
      });
      expect(verified.event.type).toBe('payment.confirmed');
      expect(deliveredEventsOf(dashboardReceiver, 'payment.confirmed')).toHaveLength(0);

      await rotateActiveDestination(ROTATED_WALLET);
      await eventually(() => {
        expect(deliveredEventsOf(dashboardReceiver, 'destination.changed')).toHaveLength(1);
      });
      const changed = deliveredEventsOf(dashboardReceiver, 'destination.changed')[0];
      if (changed === undefined) throw new Error('expected destination.changed');
      const changedBody = JSON.parse(changed.body.toString()) as {
        data?: { change?: { network?: string; livemode?: boolean } };
      };
      expect(changedBody.data?.change).toMatchObject({
        network: 'eip155:84532',
        livemode: false,
      });
      expect(deliveredEventsOf(overrideReceiver, 'destination.changed')).toHaveLength(0);
    });

    it('reuses a channel created with webhookUrl with zero warnings and routes events only to webhookUrl', async () => {
      const dashboardReceiver = await openReceiver();
      const channelReceiver = await openReceiver();
      await bootRelay();
      await registerMerchantEndpoint(dashboardReceiver.url);

      const zkpay = await createSdkClient(merchant.testApiKey);
      const first = await zkpay.getOrCreateChannel({
        network: 'base-sepolia',
        asset: 'USDC',
        referenceId: 'customer:e2e-channel',
        webhookUrl: channelReceiver.url,
      });
      const second = await zkpay.getOrCreateChannel({
        network: 'base-sepolia',
        asset: 'USDC',
        referenceId: 'customer:e2e-channel',
        webhookUrl: channelReceiver.url,
      });

      expect(second.payment.id).toBe(first.payment.id);
      expect(second.depositAddress).toBe(first.depositAddress);
      expect(second.payment.warnings ?? []).toEqual([]);

      const txHash = `0x${'a2'.repeat(32)}`;
      configureValidTransferRpc(txHash, first.depositAddress, 25_000_000n, '0x64', '0xc8');
      await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: Buffer.from(first.payment.digest, 'hex'),
        amount: '25000000',
        blockNumber: '100',
      });

      await eventually(() => {
        expect(deliveredEventsOf(channelReceiver, 'payment.confirmed', first.payment.id)).toHaveLength(1);
      });
      const delivered = deliveredEventsOf(channelReceiver, 'payment.confirmed', first.payment.id)[0];
      if (delivered === undefined) throw new Error('expected channel payment.confirmed');
      const verified = await zkpay.verifyWebhook(delivered.body, delivered.headers, {
        isMyPayment: (id) => id === first.payment.id,
        expectedMerchantId: merchant.id,
      });
      expect(verified.event.type).toBe('payment.confirmed');
      expect(deliveredEventsOf(dashboardReceiver, 'payment.confirmed')).toHaveLength(0);
    });

    it('rejects destination when apiKey is set in both the SDK and raw HTTP without creating a payment', async () => {
      const dashboardReceiver = await openReceiver();
      await bootRelay();
      await registerMerchantEndpoint(dashboardReceiver.url);

      const zkpay = await createSdkClient(merchant.testApiKey);
      await expect(
        zkpay.createPayment({
          network: 'base-sepolia',
          asset: 'USDC',
          amount: '25000000',
          destination: WALLET,
        }),
      ).rejects.toBeInstanceOf(SdkConfigError);

      const refusal = await refusalOf(
        merchant.testKey.post('/v2/payments', {
          network: 'base-sepolia',
          asset: 'USDC',
          amount: '25000000',
          destination: WALLET,
        }),
        409,
      );
      expect(refusal).toMatchObject({
        code: 'destination_managed_by_account',
        param: 'destination',
      });
      expect(await api.dataSource.manager.count(PaymentEntity)).toBe(0);
      expect(
        dashboardReceiver.received.filter((entry) => typeof entry.headers['webhook-id'] === 'string'),
      ).toHaveLength(1);
    });

    it('delivers anonymous createPayment webhooks and enforces expected.destination in verifyWebhook', async () => {
      const anonReceiver = await openReceiver();
      await bootRelay();

      const anon = await createSdkClient();
      const { payment } = await anon.createPayment({
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '25000000',
        destination: WALLET,
        webhookUrl: anonReceiver.url,
      });

      const txHash = `0x${'a3'.repeat(32)}`;
      configureValidTransferRpc(txHash, payment.deposit_address, 25_000_000n, '0x64', '0xc8');
      await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: Buffer.from(payment.digest, 'hex'),
        amount: '25000000',
        blockNumber: '100',
      });

      await eventually(() => {
        expect(deliveredEventsOf(anonReceiver, 'payment.confirmed', payment.id)).toHaveLength(1);
      });
      const delivered = deliveredEventsOf(anonReceiver, 'payment.confirmed', payment.id)[0];
      if (delivered === undefined) throw new Error('expected anonymous payment.confirmed');
      await expect(
        anon.verifyWebhook(delivered.body, delivered.headers, {
          isMyPayment: (id) => id === payment.id,
          expected: { destination: WALLET },
        }),
      ).resolves.toMatchObject({ event: { type: 'payment.confirmed' } });
      await expect(
        anon.verifyWebhook(delivered.body, delivered.headers, {
          isMyPayment: (id) => id === payment.id,
          expected: { destination: ROTATED_WALLET },
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof WebhookVerificationError && error.code === 'terms_mismatch',
      );
    });

    it('keeps older payments and webhooks working after destination rotation with no SDK config change', async () => {
      const dashboardReceiver = await openReceiver();
      await bootRelay();
      await registerMerchantEndpoint(dashboardReceiver.url);

      const zkpay = await createSdkClient(merchant.testApiKey);
      const p1 = await zkpay.createPayment({
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '25000000',
      });

      await rotateActiveDestination(ROTATED_WALLET);
      const p2 = await zkpay.createPayment({
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '25000000',
      });

      expect(p1.payment.destination.toLowerCase().endsWith(WALLET.toLowerCase())).toBe(true);
      expect(p2.payment.destination.toLowerCase().endsWith(ROTATED_WALLET.toLowerCase())).toBe(true);

      const txHash = `0x${'a4'.repeat(32)}`;
      configureValidTransferRpc(txHash, p1.payment.deposit_address, 25_000_000n, '0x64', '0xc8');
      await enqueuePaymentEvent('payment.confirmed', txHash, {
        digest: Buffer.from(p1.payment.digest, 'hex'),
        amount: '25000000',
        blockNumber: '100',
      });

      await eventually(() => {
        expect(deliveredEventsOf(dashboardReceiver, 'payment.confirmed', p1.payment.id)).toHaveLength(1);
      });
      const delivered = deliveredEventsOf(dashboardReceiver, 'payment.confirmed', p1.payment.id)[0];
      if (delivered === undefined) throw new Error('expected rotated p1 payment.confirmed');
      await expect(
        zkpay.verifyWebhook(delivered.body, delivered.headers, {
          isMyPayment: (id) => id === p1.payment.id,
          expectedMerchantId: merchant.id,
        }),
      ).resolves.toMatchObject({ event: { type: 'payment.confirmed' } });

      await expect(zkpay.getPayment(p1.payment.id)).resolves.toMatchObject({ id: p1.payment.id });
      await expect(zkpay.getPayment(p2.payment.id)).resolves.toMatchObject({ id: p2.payment.id });
      const listed = await zkpay.listPayments({ limit: 10 });
      expect(listed.unverified).toEqual([]);
      expect(listed.data.map(({ id }) => id)).toEqual(
        expect.arrayContaining([p1.payment.id, p2.payment.id]),
      );
    });
  });
});
