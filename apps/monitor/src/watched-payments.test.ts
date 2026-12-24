import { createAppDataSource } from '@app/db';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WatchedPayments } from './watched-payments.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const LAST_YEAR = new Date('2025-12-01T00:00:00Z');
const TODAY = new Date('2026-12-01T00:00:00Z');

describe('WatchedPayments', () => {
  let dataSource: DataSource;
  let payments: WatchedPayments;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE payments CASCADE');
    payments = new WatchedPayments(dataSource, 'solana', MAINNET, 2);
  });

  afterAll(async () => {
    await dataSource.query('TRUNCATE payments CASCADE');
    await dataSource.destroy();
  });

  async function addPayments(addresses: string[], network: string, createdAt: Date): Promise<void> {
    await dataSource.query(
      `INSERT INTO payments (digest, id_bytes, family, scheme, network_ref, network, anchor,
         destination, destination_caip10, nonce, deposit_bytes, deposit_address, watch_address,
         asset, amount, ref, kind, livemode, registered_via, created_at)
       SELECT sha256(address::bytea), '\\x01', 'solana', 1, '\\x01', $2, '\\x01', '\\x01', 'to',
         decode(repeat('00', 16), 'hex'), address::bytea, address, address, 'any', 1, 'ref',
         'single', true, 'anonymous', $3
       FROM unnest($1::text[]) AS address`,
      [addresses, network, createdAt],
    );
  }

  async function readPages(createdSince: Date): Promise<string[]> {
    const addresses: string[] = [];
    for await (const page of payments.addressPages(createdSince)) addresses.push(...page);
    return addresses;
  }

  it('pages through every address of its network once', async () => {
    await addPayments(['a', 'b', 'c', 'd', 'e'], MAINNET, TODAY);
    await addPayments(['other'], DEVNET, TODAY);
    expect(await readPages(new Date(0))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('pages through the addresses created since a time', async () => {
    await addPayments(['old'], MAINNET, LAST_YEAR);
    await addPayments(['new'], MAINNET, TODAY);
    expect(await readPages(TODAY)).toEqual(['new']);
  });

  it('finds the payments of its network by address and by digest', async () => {
    await addPayments(['mine'], MAINNET, TODAY);
    await addPayments(['other'], DEVNET, TODAY);

    const byAddress = await payments.byAddress(['mine', 'other', 'unknown']);
    expect([...byAddress.keys()]).toEqual(['mine']);

    const digests = await dataSource.query<{ digest: Buffer }[]>('SELECT digest FROM payments');
    const byDigest = await payments.byDigest(digests.map(({ digest }) => digest.toString('hex')));
    expect([...byDigest.values()]).toEqual([...byAddress.values()]);
  });
});
