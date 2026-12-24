import { createAppDataSource } from '@app/db';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WatchSetManager } from './store.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

describe('WatchSetManager as an address feed', () => {
  let ds: DataSource;
  let watch: WatchSetManager;

  beforeAll(async () => {
    ds = createAppDataSource(DATABASE_URL);
    await ds.initialize();
    await ds.runMigrations();
  });

  beforeEach(async () => {
    await ds.query('TRUNCATE events, transfers, payments CASCADE');
    watch = new WatchSetManager({ dataSource: ds, family: 'solana', networkFilter: DEVNET });
  });

  afterAll(async () => {
    await ds.query('TRUNCATE events, transfers, payments CASCADE');
    await ds.destroy();
  });

  /** Inserts payments `first` to `last`, each watching the address `<network>-<number>`. */
  async function insertPayments(first: number, last: number, network = DEVNET): Promise<void> {
    await ds.query(
      `
      INSERT INTO payments (digest, id_bytes, family, scheme, network_ref, network, anchor,
        destination, destination_caip10, nonce, asset, deposit_bytes, deposit_address,
        watch_address, ref, kind, livemode, registered_via)
      SELECT sha256(address::bytea), '\\x01', 'solana', 1, '\\x01', $3, '\\x01', '\\x01', 'to',
        decode(repeat('00', 16), 'hex'), 'asset', '\\x01', address, address, 'ref', 'single',
        true, 'anonymous'
      FROM (SELECT $3 || '-' || n AS address FROM generate_series($1::int, $2::int) n) numbered
      `,
      [first, last, network],
    );
  }

  async function listAddresses(): Promise<string[]> {
    const addresses: string[] = [];
    for await (const page of watch.addressPages()) addresses.push(...page);
    return addresses;
  }

  it('lists every address of its own network once, across pages', async () => {
    await insertPayments(1, 100_001);
    await insertPayments(1, 1, MAINNET);

    const addresses = await listAddresses();

    expect(addresses).toHaveLength(100_001);
    expect(new Set(addresses).size).toBe(100_001);
    expect(addresses).not.toContain(`${MAINNET}-1`);
  });

  it('lists nothing when nothing is watched', async () => {
    expect(await listAddresses()).toEqual([]);
  });

  it('announces a payment registered later, whether it was notified or found by the sync', async () => {
    await insertPayments(1, 1);
    await watch.reload();
    const announced = vi.fn();
    const stop = watch.onAddressAdded(announced);

    await insertPayments(2, 2);
    const [{ digest }] = await ds.query<[{ digest: string }]>(
      `SELECT encode(digest, 'hex') AS digest FROM payments WHERE watch_address = $1`,
      [`${DEVNET}-2`],
    );
    await watch.addByDigest(digest);
    await insertPayments(3, 3);
    await watch.syncSinceLast();
    stop();
    await insertPayments(4, 4);
    await watch.syncSinceLast();

    const addresses = announced.mock.calls.flat();
    expect(addresses).toEqual(expect.arrayContaining([`${DEVNET}-2`, `${DEVNET}-3`]));
    expect(addresses).not.toContain(`${DEVNET}-4`);
  });
});
