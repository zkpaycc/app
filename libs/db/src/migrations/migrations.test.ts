import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrivalAt, insertPayment, operatorTxOf, paymentOf } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  ALL_V2_MIGRATIONS,
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
} from '../index.js';

describe('the database schema', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const listTables = async (): Promise<string[]> => {
    const rows = await dataSource.query<{ name: string }[]>(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    return rows.map(({ name }) => name).toSorted();
  };

  it('can be taken back and built again', async () => {
    const tables = await listTables();
    expect(await dataSource.runMigrations()).toEqual([]);

    for (const _ of ALL_V2_MIGRATIONS) await dataSource.undoLastMigration();
    expect(await listTables()).toEqual(['migrations']);

    await dataSource.runMigrations();
    expect(await listTables()).toEqual(tables);
  });

  describe('the role the processes sign in as', () => {
    beforeAll(async () => {
      await dataSource.query('CREATE ROLE zkpay_app');
      await dataSource.undoLastMigration();
      await dataSource.runMigrations();
    });

    afterAll(async () => {
      await dataSource.query('DROP OWNED BY zkpay_app; DROP ROLE zkpay_app;');
    });

    const listPrivileges = async (table: string): Promise<string[]> => {
      const rows = await dataSource.query<{ privilege: string }[]>(
        `SELECT privilege FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS privilege
         WHERE has_table_privilege('zkpay_app', $1, privilege)`,
        [table],
      );
      return rows.map(({ privilege }) => privilege);
    };

    it('may only add to the log of what owners signed', async () => {
      expect(await listPrivileges('merchant_actions')).toEqual(['SELECT', 'INSERT']);
    });

    it('may read and write every other table', async () => {
      const tables = dataSource.entityMetadatas.map(({ tableName }) => tableName);
      for (const table of tables.filter((name) => name !== 'merchant_actions')) {
        expect(await listPrivileges(table), table).toEqual([
          'SELECT',
          'INSERT',
          'UPDATE',
          'DELETE',
        ]);
      }
    });

    it('may only read which migrations ran', async () => {
      expect(await listPrivileges('migrations')).toEqual(['SELECT']);
    });
  });

  describe('a payment', () => {
    it.each<[string, Partial<PaymentEntity>, string]>([
      ['an id over 512 bytes', { idBytes: Buffer.alloc(513) }, 'payments_id_bytes_check'],
      ['a scheme of 0', { scheme: 0 }, 'payments_scheme_check'],
      ['an amount of 0', { amount: '0' }, 'payments_amount_check'],
    ])('cannot have %s', async (_, change, constraint) => {
      await expect(insertPayment(dataSource, change)).rejects.toThrow(constraint);
    });

    it('is stored with its terms or not at all', async () => {
      const { terms: _, ...withoutTerms } = paymentOf();

      await expect(
        dataSource.getRepository(PaymentEntity).insert(withoutTerms),
      ).rejects.toThrow('null value in column "terms"');
    });

    it('holds more than the largest amount one transfer can have', async () => {
      const receivedConfirmed = (2n ** 257n).toString(10);

      expect(await insertPayment(dataSource, { receivedConfirmed })).toMatchObject({
        receivedConfirmed,
      });
    });
  });

  describe('a transfer', () => {
    let arrival: Partial<TransferEntity>;

    const insert = (transfer: Partial<TransferEntity>): Promise<unknown> =>
      dataSource.getRepository(TransferEntity).insert({ ...transfer });

    beforeEach(async () => {
      arrival = arrivalAt(await insertPayment(dataSource));
      await insert(arrival);
    });

    it('is stored once', async () => {
      await expect(insert(arrival)).rejects.toThrow('transfers_unique_fact');
    });

    it('can share its transaction with others', async () => {
      await insert({ ...arrival, source: 'log:1' });
      await insert({ ...arrival, direction: 'sweep' });
    });

    it('belongs to a payment that exists', async () => {
      await expect(
        insert({ ...arrival, source: 'log:1', digest: randomBytes(32) }),
      ).rejects.toThrow('transfers_digest_fkey');
    });
  });

  describe('a transaction of ours that is under way', () => {
    let payment: PaymentEntity;
    let sent: OperatorTxEntity;

    const save = (change: Partial<OperatorTxEntity>): Promise<OperatorTxEntity> =>
      dataSource.getRepository(OperatorTxEntity).save(operatorTxOf(payment, change));

    beforeEach(async () => {
      payment = await insertPayment(dataSource);
      sent = await save({ nonce: '7', signerAddress: payment.depositAddress });
    });

    it('has its nonce to itself', async () => {
      const { nonce, signerAddress } = sent;
      await expect(save({ nonce, signerAddress })).rejects.toThrow('operator_txs_one_per_nonce');
      await expect(save({ nonce })).resolves.toBeDefined();

      await dataSource.getRepository(OperatorTxEntity).update(sent.id, { status: 'expired' });

      await expect(save({ nonce, signerAddress })).resolves.toBeDefined();
    });

    it('shares its nonce with one replacement', async () => {
      const { nonce, signerAddress, id: replacesId } = sent;
      await save({ nonce, signerAddress, replacesId });

      await expect(save({ nonce, signerAddress, replacesId })).rejects.toThrow(
        'operator_txs_one_replacement',
      );
    });
  });
});
