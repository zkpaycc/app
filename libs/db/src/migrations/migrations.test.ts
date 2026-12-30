import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrivalAt, insertPayment, operatorTxOf } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  ALL_V2_MIGRATIONS,
  ApiKeyEntity,
  DestinationEntity,
  EventEntity,
  MerchantActionEntity,
  MerchantEntity,
  MerchantWalletEntity,
  OperatorTxEntity,
  PaymentEntity,
  TransferEntity,
  UnsweptBalanceEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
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
      ['a mismatched family', { family: 'solana' }, 'payments_check'],
      ['a single payment without amount', { kind: 'single', amount: null }, 'payments_check2'],
      [
        'an anonymous payment with reference_id',
        { merchantId: null, referenceId: 'ORD-1' },
        'payments_check3',
      ],
      [
        'received_in_time above received_confirmed',
        { receivedConfirmed: '10', receivedInTime: '11' },
        'payments_check',
      ],
      ['a non-10-char ref', { ref: 'ABC' }, 'payments_ref_check'],
      [
        'non-object metadata',
        { metadata: ['bad'] as unknown as Record<string, string> },
        'payments_metadata_check',
      ],
    ])('cannot have %s', async (_, change, constraint) => {
      await expect(insertPayment(dataSource, change)).rejects.toThrow(constraint);
    });

    it('holds more than the largest amount one transfer can have', async () => {
      const receivedConfirmed = (2n ** 257n).toString(10);

      expect(await insertPayment(dataSource, { receivedConfirmed })).toMatchObject({
        receivedConfirmed,
      });
    });

    it('enforces the new schema invariants across merchant, webhook, and sweeper tables', async () => {
      await expect(
        dataSource.getRepository(MerchantEntity).insert({ displayName: '' }),
      ).rejects.toThrow('merchants_display_name_check');

      const merchant = await dataSource
        .getRepository(MerchantEntity)
        .save({ displayName: 'Checks Ltd' });
      const action = await dataSource.getRepository(MerchantActionEntity).save({
        merchantId: merchant.id,
        account: `eip155:1:0x${'11'.repeat(20)}`,
        action: 'wallet.add',
        params: {},
        origin: 'https://dashboard.example.com',
        signedText: 'check',
        signature: '0x',
      });

      await dataSource.getRepository(MerchantWalletEntity).insert({
        merchantId: merchant.id,
        family: 'eip155',
        address: `0x${'aa'.repeat(20)}`,
        role: 'owner',
      });
      await expect(
        dataSource.getRepository(MerchantWalletEntity).insert({
          merchantId: merchant.id,
          family: 'eip155',
          address: `0x${'bb'.repeat(20)}`,
          role: 'owner',
        }),
      ).rejects.toThrow('merchant_wallets_one_owner');
      await expect(
        dataSource.getRepository(MerchantWalletEntity).insert({
          merchantId: merchant.id,
          family: 'eip155',
          address: `0x${'cc'.repeat(20)}`,
          role: 'staff',
        }),
      ).rejects.toThrow('merchant_wallets_check2');
      await expect(
        dataSource.getRepository(MerchantWalletEntity).insert({
          merchantId: merchant.id,
          family: 'eip155',
          address: `0x${'dd'.repeat(20)}`,
          role: 'staff',
          addedActionId: action.id,
          joinedActionId: action.id,
          removedAt: new Date(),
        }),
      ).rejects.toThrow('merchant_wallets_check1');

      await expect(
        dataSource.getRepository(ApiKeyEntity).insert({
          merchantId: merchant.id,
          prefix: 'short',
          secretHash: randomBytes(32),
          scopes: ['payments:read'],
          testMode: true,
          createdActionId: action.id,
        }),
      ).rejects.toThrow('api_keys_prefix_check');
      await expect(
        dataSource.getRepository(ApiKeyEntity).insert({
          merchantId: merchant.id,
          prefix: '12345678',
          secretHash: randomBytes(32),
          scopes: [],
          testMode: true,
          createdActionId: action.id,
        }),
      ).rejects.toThrow('api_keys_scopes_check');

      await expect(
        dataSource.getRepository(DestinationEntity).insert({
          merchantId: merchant.id,
          network: 'eip155:8453',
          livemode: true,
          destination: Buffer.alloc(0),
          caip10: 'eip155:8453:0x',
          status: 'active',
          activatedActionId: action.id,
        }),
      ).rejects.toThrow('destinations_destination_check');

      const payment = await insertPayment(dataSource, { merchantId: merchant.id });
      const opTx = await dataSource
        .getRepository(OperatorTxEntity)
        .save(operatorTxOf(payment, { status: 'signed' }));
      await expect(
        dataSource
          .getRepository(OperatorTxEntity)
          .save(operatorTxOf(payment, { status: 'broadcast', broadcastAt: null })),
      ).rejects.toThrow('operator_txs_check1');
      await expect(
        dataSource.getRepository(UnsweptBalanceEntity).insert({
          digest: payment.digest,
          asset: payment.asset,
          amount: '100',
          operatorTxId: opTx.id,
          minedTxId: opTx.id,
        }),
      ).rejects.toThrow('unswept_balances_check');

      await expect(
        dataSource.getRepository(WebhookEndpointEntity).insert({
          merchantId: merchant.id,
          url: 'https://hooks.example.com/1',
          pendingTypesSet: true,
        }),
      ).rejects.toThrow('webhook_endpoints_check1');
      await expect(
        dataSource.getRepository(WebhookEndpointEntity).insert({
          merchantId: merchant.id,
          url: 'https://hooks.example.com/1',
          status: 'disabled',
        }),
      ).rejects.toThrow('webhook_endpoints_status_check');
      await expect(
        dataSource.getRepository(WebhookEndpointEntity).insert({
          paymentDigest: payment.digest,
          url: 'https://hooks.example.com/inline',
          pendingUrl: 'https://hooks.example.com/other',
        }),
      ).rejects.toThrow('webhook_endpoints_check2');
      await expect(
        dataSource.getRepository(WebhookEndpointEntity).insert({
          merchantId: merchant.id,
          url: 'https://hooks.example.com/1',
          types: [],
        }),
      ).rejects.toThrow('webhook_endpoints_types_check');

      const endpoint = await dataSource.getRepository(WebhookEndpointEntity).save({
        merchantId: merchant.id,
        url: 'https://hooks.example.com/ok',
      });
      const event = await dataSource.getRepository(EventEntity).save({
        id: `evt_chk_${randomBytes(6).toString('hex')}`,
        type: 'webhook.ping',
        merchantId: merchant.id,
        livemode: true,
        data: { merchant_id: merchant.id, endpoint_id: endpoint.id },
        dedupeKey: `chk:${randomBytes(6).toString('hex')}`,
      });
      await expect(
        dataSource.getRepository(WebhookDeliveryEntity).insert({
          eventSeq: event.seq,
          endpointId: endpoint.id,
          type: event.type,
          livemode: true,
          receiver: endpoint.id,
          attempts: 1,
          attemptsBeforeResend: 2,
          givesUpAt: new Date(Date.now() + 60_000),
        }),
      ).rejects.toThrow('webhook_deliveries_check');
      await expect(
        dataSource.getRepository(TransferEntity).insert({
          ...arrivalAt(payment, { source: 'log:fee', direction: 'in', feeAmount: '1' }),
        }),
      ).rejects.toThrow('transfers_check');
      await expect(
        dataSource.getRepository(TransferEntity).insert({
          ...arrivalAt(payment, { source: 'log:unk', match: 'unknown_asset', digest: payment.digest }),
        }),
      ).rejects.toThrow('transfers_check1');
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
