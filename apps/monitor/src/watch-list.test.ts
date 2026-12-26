import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHAIN_FAMILIES, RegistryProvider, RpcProviderPool } from '@app/chain';
import { PaymentEntity } from '@app/db';
import { CORE_TERM_TAGS, decodeId, digest as digestOf, encodeId } from '@zkpay/core';
import { NETWORKS } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startJsonRpcServer } from '../../../test/json-rpc-server.js';
import { insertPayment } from '../../../test/payments.js';
import { providerAt } from '../../../test/provider-at.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import { openTemporaryFolder } from '../../../test/temporary-folder.js';
import { storeWatchList } from './watch-list.js';

const { SEPOLIA, BASE_SEPOLIA, SOLANA_DEVNET } = NETWORKS;
const MERCHANT = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const SOLANA_MERCHANT = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
/** Whoever does not know a term with this tag or a higher one must not pay. */
const FIRST_TAG_TO_UNDERSTAND = 0x80;

describe('storeWatchList', () => {
  const registry = new RegistryProvider();
  const resources = new AsyncDisposableStack();
  let dataSource: DataSource;
  let folder: string;

  beforeAll(async () => {
    dataSource = resources.adopt(await openEmptyDatabase(), (opened) => opened.destroy());
    folder = await openTemporaryFolder(resources);
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE payments CASCADE');
  });

  afterAll(() => resources.disposeAsync());

  function mint(amount?: bigint, network: string = SEPOLIA): ReturnType<typeof mintId> {
    const destination = network === SOLANA_DEVNET ? SOLANA_MERCHANT : MERCHANT;
    const asset = `${network}/slip44:${network === SOLANA_DEVNET ? '501' : '60'}`;
    return mintId({ network, asset, ...(amount && { amount }) }, { destination });
  }

  async function store(
    lines: readonly string[],
    readers: ReadonlyMap<string, unknown> = new Map([[SEPOLIA, undefined]]),
  ): ReturnType<typeof storeWatchList> {
    const filePath = join(folder, 'watch-ids.txt');
    await writeFile(filePath, lines.join('\n'));
    return storeWatchList({ filePath, dataSource, registry, readers });
  }

  it('stores every payment once, however often it is listed', async () => {
    const priced = await mint(5n);
    const open = await mint();
    const list = ['# invoices', priced.id, '', `  ${open.id}\r`, priced.id.toUpperCase()];

    expect(await store(list)).toEqual({ listed: 2, added: 2 });
    expect(await store(list)).toEqual({ listed: 2, added: 0 });

    const payments = await dataSource
      .getRepository(PaymentEntity)
      .find({ order: { amount: { direction: 'ASC', nulls: 'LAST' } } });
    const common = {
      network: SEPOLIA,
      destinationCaip10: `${SEPOLIA}:${MERCHANT}`,
      asset: `${SEPOLIA}/slip44:60`,
      registeredVia: 'selfhost',
      livemode: false,
    };
    expect(payments).toMatchObject([
      { ...common, amount: '5', kind: 'single', depositAddress: priced.deposit.address },
      { ...common, amount: null, kind: 'reusable', depositAddress: open.deposit.address },
    ]);
  });

  it('names every line that cannot be watched, and stores none', async () => {
    const good = await mint();
    const elsewhere = await mint(1n, BASE_SEPOLIA);
    const { fields } = decodeId(good.id);
    const idOf = (change: object): string => encodeId({ ...fields, terms: [], ...change });
    const term = (tag: number, hex: string): object => ({
      terms: [{ tag, value: Buffer.from(hex, 'hex') }],
    });

    const stored = store([
      good.id,
      `${good.id}x`,
      '',
      elsewhere.id,
      idOf({ networkRef: Buffer.from('0539', 'hex') }),
      idOf(term(CORE_TERM_TAGS.asset, 'fa'.repeat(20))),
      idOf(term(CORE_TERM_TAGS.quoteExpiry, 'ffffffffff')),
      idOf(term(FIRST_TAG_TO_UNDERSTAND, '01')),
    ]);

    await expect(stored).rejects.toThrow(
      [
        'WATCH_IDS_PATH lists ids that cannot be watched',
        'line 2: Payment ID bech32m checksum verification failed',
        `line 4: ${BASE_SEPOLIA} is not in ENABLED_NETWORKS`,
        'line 5: the registry does not list its network',
        'line 6: the registry does not list the asset it asks for',
        'line 7: its quote expires after the year 9999',
        'line 8: it has a term that this version does not know',
      ].join('\n'),
    );
    expect(await dataSource.getRepository(PaymentEntity).count()).toBe(0);
  });

  describe('on a chain that has to be asked about contracts', () => {
    function readersOf(url: string): ReadonlyMap<string, unknown> {
      const pool = new RpcProviderPool({ network: SOLANA_DEVNET, providers: [providerAt(url)] });
      return new Map([[SOLANA_DEVNET, CHAIN_FAMILIES.get('solana')?.createReader(pool)]]);
    }

    it('asks once about each', async () => {
      const node = await startJsonRpcServer();
      node.answers = {
        getGenesisHash: { result: DEVNET_GENESIS_HASH },
        getAccountInfo: { result: { context: { slot: 1 }, value: null } },
      };
      const first = await mint(1n, SOLANA_DEVNET);
      const second = await mint(2n, SOLANA_DEVNET);

      const stored = store([first.id, second.id], readersOf(node.url));

      await expect(stored).rejects.toThrow(
        [
          'line 1: its contract is unsupported (not-deployed)',
          'line 2: its contract is unsupported (not-deployed)',
        ].join('\n'),
      );
      const asked = node.requests.filter(({ method }) => method === 'getAccountInfo');
      expect(asked).toHaveLength(1);
      node.close();
    });

    it('needs no node for payments that are stored already', async () => {
      const { id } = await mint(1n, SOLANA_DEVNET);
      await insertPayment(dataSource, { digest: Buffer.from(digestOf(decodeId(id).payload)) });

      const readers = readersOf('http://127.0.0.1:1');
      expect(await store([id], readers)).toEqual({ listed: 1, added: 0 });
    });
  });
});
