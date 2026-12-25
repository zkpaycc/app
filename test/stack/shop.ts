import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Snapshot } from '@zkpay/registry';
import { createZkpay, type ZkpayClient } from '@zkpay/sdk';
import type { VerifiedWebhook } from '@zkpay/sdk/webhooks';
import type { Address } from 'viem';
import { listen } from '../listen.js';
import { openAccount } from './account.js';
import type { Api } from './api.js';
import type { LocalChain } from './local-chain.js';
import type { Story } from './stories.js';

const FAMILY_IN_SDK = { eip155: 'evm', solana: 'solana', sui: 'sui' } as const;

export type ShopServer = 'works' | 'hangs' | 'closed';

export interface Webhook {
  readonly event: VerifiedWebhook['event'];
  readonly at: number;
}

interface Sale {
  readonly chain: LocalChain;
  readonly story: Story;
}

export interface Order extends Sale {
  readonly reference: string;
}

interface ShopOptions {
  readonly api: Api;
  readonly signer: Address;
  readonly snapshot: Snapshot;
  readonly chains: readonly LocalChain[];
}

export class Shop {
  readonly wallets = new Map<LocalChain, string>();
  readonly orders = new Map<string, Order>();
  readonly webhooks: Webhook[] = [];
  readonly refused: unknown[] = [];
  /** What our logs must not hold. */
  readonly secrets: string[] = [];
  serverIs: ShopServer = 'works';
  private readonly orderBook = randomUUID();
  private sales = 0;
  private merchantId = '';
  private client: ZkpayClient | undefined;

  static async open(
    resources: AsyncDisposableStack,
    { api, signer, snapshot, chains }: ShopOptions,
  ): Promise<Shop> {
    const shop = new Shop();
    const server = createServer((request, response) => {
      void shop.take(request, response);
    });
    const url = await listen(resources, server);
    for (const chain of chains) shop.wallets.set(chain, await chain.createWallet());
    const wallets = [...shop.wallets];
    const account = await openAccount(
      api,
      wallets.map(([{ family }, destination]) => ({ family, destination })),
    );
    shop.client = createZkpay({
      apiKey: account.testKey,
      baseUrl: api.url,
      fetch: api.fetch,
      destinations: Object.fromEntries(
        wallets.map(([{ family }, wallet]) => [FAMILY_IN_SDK[family], wallet]),
      ),
      snapshot,
      webhookSigners: [signer],
    });
    shop.merchantId = account.id;
    shop.secrets.push(...account.secrets, new URL(url).host, shop.orderBook);
    await account.addWebhookEndpoint(`${url}/zkpay`);
    return shop;
  }

  get zkpay(): ZkpayClient {
    if (this.client === undefined) throw new Error('The shop has no account yet');
    return this.client;
  }

  async sell(sale: Sale): Promise<{ id: string; depositAddress: string }> {
    const { chain, story } = sale;
    const { coin, amount } = story.price;
    this.sales += 1;
    const reference = `${this.orderBook} ${String(this.sales)}`;
    const { payment } = await this.zkpay.createPayment({
      network: chain.network,
      asset: coin === 'native' ? chain.nativeSymbol : coin,
      referenceId: reference,
      ...(amount === undefined ? {} : { amount }),
    });
    this.orders.set(payment.id, { ...sale, reference });
    return { id: payment.id, depositAddress: payment.deposit_address };
  }

  private async take(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.serverIs === 'hangs') return;
    if (this.serverIs === 'closed') {
      request.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    try {
      const { event } = await this.zkpay.verifyWebhook(Buffer.concat(chunks), request.headers, {
        isMyPayment: (id) => this.orders.has(id),
        expectedMerchantId: this.merchantId,
      });
      this.webhooks.push({ event, at: Date.now() });
      response.writeHead(204).end();
    } catch (error) {
      this.refused.push(error);
      response.writeHead(400).end();
    }
  }
}
