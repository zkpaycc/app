import { readFileSync } from 'node:fs';
import { RegistryProvider, RpcProviderPool, parseRpcConfigJson } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { ChainMonitor, MONITOR_FAMILIES } from '@app/monitor';
import { CORE_TERM_TAGS, FAMILY_CODES, decodeId, digest, encodeId } from '@zkpay/core';
import { schemeConstants } from '@zkpay/chains/evm';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eventually } from '../eventually.js';
import { DATABASE_URL, REDIS_URL } from '../stores.js';
import { findTransfer, type PublicTransfer } from './public-transfers.js';

const { networks } = parseRpcConfigJson(
  readFileSync(new URL('../../terraform/live/rpc-config.json', import.meta.url), 'utf8'),
);
const publicProviders = Object.entries(networks).map(
  ([network, providers]) =>
    [network, providers.filter((provider) => provider.auth === undefined)] as const,
);

/** A provider that refuses every lookup counts as down after a minute, and OnFinality does that. */
const LONGEST_WAIT_MS = 150_000;

describe('the monitor on live testnets', () => {
  const registry = new RegistryProvider().client;
  let dataSource: DataSource;
  let redis: Redis;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    redis = new Redis(REDIS_URL);
  });

  afterAll(async () => {
    await redis.quit();
    await dataSource.destroy();
  });

  async function watch(network: string, family: string, transfer: PublicTransfer): Promise<void> {
    const native = registry
      .getSnapshot()
      .assets.find((asset) => asset.network === network && asset.standard === 'native');
    const address = Buffer.from(transfer.to);
    const { payload } = decodeId(
      encodeId({
        family: FAMILY_CODES.eip155,
        scheme: 1,
        networkRef: Buffer.from('01', 'hex'),
        anchor: schemeConstants().factoryBytes,
        destination: address.subarray(0, 20),
        nonce: crypto.getRandomValues(new Uint8Array(16)),
        terms: [{ tag: CORE_TERM_TAGS.amount, value: bytesOf(transfer.amount) }],
      }),
    );
    await dataSource.query(
      `INSERT INTO payments (digest, id_bytes, family, scheme, network, anchor,
         destination, destination_caip10, asset, amount, deposit_bytes,
         deposit_address, watch_address, ref, kind, livemode, registered_via)
       VALUES ($1, $2, $3, 1, $4, '\\x01', '\\x01', 'to',
         $5, $6, $7, $8, $8, '0123456789', 'single', false, 'anonymous')`,
      [
        Buffer.from(digest(payload)),
        Buffer.from(payload),
        family,
        network,
        native?.id,
        transfer.amount.toString(10),
        address,
        transfer.to,
      ],
    );
  }

  it.concurrent.each(publicProviders)(
    'finds and confirms a payment on %s',
    async (network, providers) => {
      const family = registry.getNetwork(network)?.family ?? '';
      const pool = new RpcProviderPool({ network, providers });
      const adapter = MONITOR_FAMILIES.get(family)?.createAdapter({ network, pool, registry });
      if (adapter === undefined) throw new Error(`No adapter for ${network}`);
      const url = providers.find(({ transport }) => transport !== 'grpc')?.url ?? '';
      const height = await adapter.scanner.finalHeight();
      const transfer = await findTransfer(family, url, height);
      await watch(network, family, transfer);

      // The free nodes serve only about every seventh block of Solana, and then refuse this one too.
      if (family === 'solana') {
        vi.spyOn(adapter.scanner, 'tip').mockResolvedValue(transfer.height);
      }

      const monitor = new ChainMonitor({
        adapter,
        dataSource,
        redis,
        registry,
        firstBlock: transfer.height,
      });
      monitor.start();
      try {
        await eventually(
          async () => {
            expect(
              await dataSource.query(
                `SELECT t.amount, t.block_number, t.status, p.paid_at IS NOT NULL AS is_paid
               FROM transfers t JOIN payments p USING (digest)
               WHERE t.network = $1 AND t.tx_hash = $2`,
                [network, transfer.txHash],
              ),
            ).toEqual([
              {
                amount: transfer.amount.toString(10),
                block_number: transfer.height.toString(10),
                status: 'confirmed',
                is_paid: true,
              },
            ]);
          },
          { timeout: LONGEST_WAIT_MS, interval: 500 },
        );
      } finally {
        await monitor.stop();
      }
    },
  );
});

function bytesOf(amount: bigint): Buffer {
  const hex = amount.toString(16);
  return Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex');
}
