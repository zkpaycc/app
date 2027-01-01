import { randomBytes } from 'node:crypto';
import {
  OperatorTxEntity,
  PaymentEntity,
  UnsweptBalanceEntity,
  lockPayments,
  type TransferEntity,
} from '@app/db';
import { createLogger } from '@app/domain';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import {
  ETH,
  NETWORK,
  USDC,
  arrivalAt,
  insertPayment,
  paymentOf,
  recordTransfers,
  refusalOf,
  sweepOf,
} from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  SweepStore,
  readSpentToday,
  type DueBalance,
  type SignedTransaction,
} from './sweep-store.js';

const SIGNER = `0x${'0f'.repeat(20)}`;

interface ListedBalance {
  readonly attempts: number;
  readonly error: string | null;
  readonly claimed: boolean;
  readonly minutes: number | null;
}

describe('SweepStore', () => {
  const { anchor } = paymentOf();
  let dataSource: DataSource;
  let store: SweepStore;
  let logs: { readonly message: string }[];

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    logs = [];
    store = createStore();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  function createStore(network = NETWORK): SweepStore {
    const sink = (line: string): void => {
      logs.push(JSON.parse(line) as (typeof logs)[number]);
    };
    return new SweepStore(dataSource, network, createLogger('test', { sink }));
  }

  async function pay(
    arrival: Partial<TransferEntity> = {},
    change: Partial<PaymentEntity> = {},
  ): Promise<PaymentEntity> {
    const payment = await insertPayment(dataSource, change);
    await recordTransfers(dataSource, payment, arrivalAt(payment, arrival));
    return payment;
  }

  function listDue(change: Partial<Parameters<SweepStore['listDue']>[0]> = {}): Promise<DueBalance[]> {
    return store.listDue({
      thresholds: new Map([[USDC, 100n]]),
      anchors: [anchor],
      limit: 50,
      ...change,
    });
  }

  const sign = (change: Partial<SignedTransaction> = {}): SignedTransaction => ({
    signerAddress: SIGNER,
    nonce: '7',
    rawTx: Buffer.of(2),
    txHash: `0x${randomBytes(32).toString('hex')}`,
    feeCap: '0',
    ...change,
  });

  const updateBalances = (change: string): Promise<unknown> =>
    dataSource.query(`UPDATE unswept_balances SET ${change}`);

  const listBalances = (): Promise<ListedBalance[]> =>
    dataSource.query(
      `SELECT attempts, last_error AS error, operator_tx_id IS NOT NULL AS claimed,
              round(extract(epoch FROM next_attempt_at - now()) / 60)::int AS minutes
       FROM unswept_balances ORDER BY amount, digest`,
    );

  const listWaitingForLocks = (): Promise<object[]> =>
    dataSource.query(
      `SELECT FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );

  const listStatuses = async (): Promise<string[]> =>
    (await dataSource.getRepository(OperatorTxEntity).find({ order: { createdAt: 'ASC' } })).map(
      ({ status }) => status,
    );

  const reload = ({ digest }: PaymentEntity): Promise<PaymentEntity> =>
    dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest });

  describe('listing what is due', () => {
    const listDueDigests = async (...query: Parameters<typeof listDue>): Promise<Buffer[]> =>
      (await listDue(...query)).map(({ digest }) => digest);

    async function payNewestFirst(column: 'next_attempt_at' | 'waiting_since'): Promise<Buffer[]> {
      const payments = [await pay(), await pay(), await pay()];
      for (const [minutes, { digest }] of payments.entries()) {
        await dataSource.query(
          `UPDATE unswept_balances SET ${column} = now() - $2::int * interval '1 minute'
           WHERE digest = $1`,
          [digest, minutes],
        );
      }
      return payments.map(({ digest }) => digest);
    }

    it('gives what a sweep of the balance needs', async () => {
      const { digest, idBytes, depositAddress, destination } = await pay();

      expect(await listDue()).toEqual([
        {
          digest,
          asset: USDC,
          threshold: 100n,
          idBytes,
          depositAddress,
          destination,
          attempts: 0,
          lastError: null,
          maxBatchSize: null,
        },
      ]);
    });

    it('finds a balance that is worth a sweep behind hundreds that are not', async () => {
      await Promise.all(Array.from({ length: 200 }, () => pay({ amount: '99' })));
      const { digest } = await pay();

      expect(await listDue()).toMatchObject([{ digest }]);
    });

    it.each([
      ['waits for its next try', `next_attempt_at = now() + interval '1 minute'`],
      ['has had its last try', 'next_attempt_at = NULL'],
      ['has an asset without a threshold', `asset = '${ETH}'`],
    ])('leaves out a balance that %s', async (_, change) => {
      await pay();
      await updateBalances(change);

      expect(await listDue()).toEqual([]);
    });

    it('leaves out a balance that a sweep is taking', async () => {
      await pay();
      await store.reserve(sign(), await listDue());

      expect(await listDue()).toEqual([]);
    });

    it('passes over deposits of a contract that is not deployed', async () => {
      await pay({}, { anchor: randomBytes(20) });
      const { digest } = await pay();

      expect(await listDue({ limit: 1 })).toMatchObject([{ digest }]);
    });

    it('keeps 4 of 5 places for balances without a failed try, and none for old contracts', async () => {
      const payFiveTimes = (change?: Partial<PaymentEntity>): Promise<PaymentEntity[]> =>
        Promise.all(Array.from({ length: 5 }, () => pay({}, change)));
      await payFiveTimes();
      await updateBalances(`attempts = 1, next_attempt_at = now() - interval '1 hour'`);
      await payFiveTimes({ anchor: randomBytes(20) });
      await updateBalances(`next_attempt_at = next_attempt_at - interval '1 minute'`);
      await payFiveTimes();

      const due = await listDue({ limit: 5 });

      expect(due.map(({ attempts }) => attempts)).toEqual([0, 0, 0, 0, 1]);
    });

    it('starts with those that are due the longest', async () => {
      const [, second, oldest] = await payNewestFirst('next_attempt_at');

      expect(await listDueDigests({ limit: 2 })).toEqual([oldest, second]);
    });

    it('moves balances to the back in the order that it is given', async () => {
      const digests = await payNewestFirst('waiting_since');
      const order = [...digests.slice(1), ...digests.slice(0, 1)];

      await store.moveToBack(order.map((digest) => ({ digest, asset: USDC })));

      expect(await listDueDigests()).toEqual(order);
    });

    it('lets others go first when a balance is moved to the back', async () => {
      const first = await pay();
      const second = await pay();
      await updateBalances(`next_attempt_at = now() - interval '1 minute'`);
      const due = await listDue();

      await store.moveToBack(due.filter(({ digest }) => digest.equals(first.digest)));

      expect(await listDueDigests()).toEqual([second.digest, first.digest]);
    });
  });

  describe('reserving balances for a transaction', () => {
    it('stores the transaction and shows the payments as pending', async () => {
      const payment = await pay();

      const operatorTx = await store.reserve(sign({ feeCap: '9' }), await listDue());

      expect(await store.listInFlight()).toEqual([operatorTx]);
      expect(operatorTx).toMatchObject({
        network: NETWORK,
        purpose: 'sweep',
        status: 'signed',
        nonce: '7',
        feeCap: '9',
        digests: [payment.digest],
      });
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'pending' });
    });

    it('happens once, however many sweepers try', async () => {
      await pay();
      const due = await listDue();

      const results = await Promise.allSettled([
        store.reserve(sign({ nonce: '7' }), due),
        createStore().reserve(sign({ nonce: '8' }), due),
      ]);

      expect(results.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
      expect(await listStatuses()).toHaveLength(1);
    });

    it('waits for the monitor, which writes the payment before the balance too', async () => {
      const { digest } = await pay();
      const due = await listDue();
      let reserving: Promise<OperatorTxEntity> | undefined;

      await dataSource.transaction(async (monitor) => {
        await lockPayments(monitor, [digest]);
        reserving = store.reserve(sign(), due);
        await eventually(async () => {
          expect(await listWaitingForLocks()).toHaveLength(1);
        });
        await monitor.query('UPDATE unswept_balances SET amount = amount + 1');
      });

      await expect(reserving).resolves.toMatchObject({ status: 'signed' });
    });

    it('takes all of the balances or none', async () => {
      const first = await pay();
      const [taken] = await listDue();
      await pay();
      const both = await listDue();
      await store.reserve(sign(), taken === undefined ? [] : [taken]);

      await expect(store.reserve(sign({ nonce: '8' }), both)).rejects.toThrow('already');

      expect(await store.listInFlight()).toMatchObject([{ digests: [first.digest] }]);
    });

    describe('that is built the same as an earlier one', () => {
      const signed = sign();
      const again = { ...signed, rawTx: Buffer.of(3) };
      let earlier: OperatorTxEntity;

      beforeEach(async () => {
        await pay();
        earlier = await store.reserve(signed, await listDue());
      });

      it('is refused while the earlier one is under way', async () => {
        await expect(store.reserve(again, [])).rejects.toThrow('is already stored');
      });

      it('replaces the earlier one after that expired', async () => {
        await store.recordBroadcast(earlier);
        await store.expire([earlier], 'expired');

        expect(await store.reserve(again, await listDue())).toMatchObject({
          id: earlier.id,
          status: 'signed',
          rawTx: Buffer.of(3),
          broadcastAt: null,
        });
      });
    });
  });

  describe('reading what our wallet spent today', () => {
    const signFor = (feeCap: string, change?: Partial<SignedTransaction>): Promise<OperatorTxEntity> =>
      store.reserve(sign({ feeCap, ...change }), []);

    const readSpent = (signer = SIGNER, network = NETWORK): Promise<bigint> =>
      readSpentToday(dataSource, network, signer);

    it('is nothing before the first transaction', async () => {
      expect(await readSpent()).toBe(0n);
    });

    it('adds up what each transaction can cost at most', async () => {
      await signFor('5', { nonce: '7' });
      await signFor('10', { nonce: '8' });
      await signFor('100', { nonce: null });
      const failed = await signFor('1000', { nonce: null });
      await store.settle([failed], { txHash: failed.txHash, revertReason: 'out of gas' });

      expect(await readSpent()).toBe(1115n);
    });

    it('counts one version of a transaction, as only one is mined', async () => {
      const first = await signFor('100');
      const second = await store.reserveReplacement(sign({ feeCap: '113' }), first);
      expect(await readSpent()).toBe(113n);

      await store.settle([first, second], { txHash: first.txHash });
      expect(await readSpent()).toBe(100n);
    });

    it('leaves out a transaction that no block took', async () => {
      await store.expire([await signFor('100')], 'dropped');

      expect(await readSpent()).toBe(0n);
    });

    it('starts at zero at midnight UTC', async () => {
      const { id } = await signFor('100');
      const midnight = new Date().setUTCHours(0, 0, 0, 0);
      const operatorTxs = dataSource.getRepository(OperatorTxEntity);

      await operatorTxs.update({ id }, { createdAt: new Date(midnight) });
      expect(await readSpent()).toBe(100n);

      await operatorTxs.update({ id }, { createdAt: new Date(midnight - 1) });
      expect(await readSpent()).toBe(0n);
    });

    it('counts what is signed again today, however long ago the first try expired', async () => {
      const signed = sign({ feeCap: '100' });
      const first = await store.reserve(signed, []);
      await store.expire([first], 'expired');
      await dataSource
        .getRepository(OperatorTxEntity)
        .update({ id: first.id }, { createdAt: new Date('2026-01-01T00:00:00Z') });

      await store.reserve(signed, []);

      expect(await readSpent()).toBe(100n);
    });

    it('leaves out other wallets and networks', async () => {
      await createStore('eip155:1').reserve(sign({ feeCap: '100' }), []);

      expect(await readSpent('0x0b', 'eip155:1')).toBe(0n);
      expect(await readSpent(SIGNER, NETWORK)).toBe(0n);
    });
  });

  describe('recording broadcast acceptance and expiry', () => {
    let operatorTx: OperatorTxEntity;

    beforeEach(async () => {
      await pay();
      operatorTx = await store.reserve(sign(), await listDue());
    });

    it('remembers when it was accepted', async () => {
      await store.recordBroadcast(operatorTx);

      const [sent] = await store.listInFlight();
      expect(sent).toMatchObject({ status: 'broadcast' });
      expect(Date.now() - (sent?.broadcastAt?.getTime() ?? 0)).toBeLessThan(60_000);
    });

    it('keeps the time of the first when it is accepted again', async () => {
      await store.recordBroadcast(operatorTx);
      const broadcastAt = new Date('2026-01-01T00:00:00Z');
      await dataSource.getRepository(OperatorTxEntity).update({ id: operatorTx.id }, { broadcastAt });

      await store.recordBroadcast(operatorTx);

      expect(await store.listInFlight()).toMatchObject([{ broadcastAt }]);
    });

    it('sweeps the balances with another one a minute after it was refused', async () => {
      await store.expire([operatorTx], 'no funds', 60);

      expect(await store.listInFlight()).toEqual([]);
      expect(await listBalances()).toEqual([
        { attempts: 0, error: 'no funds', claimed: false, minutes: 1 },
      ]);
    });
  });

  it('lists the balances that a transaction or its replacement sweeps', async () => {
    const { digest, depositAddress } = await pay();
    const operatorTx = await store.reserve(sign(), await listDue());
    const replacement = await store.reserveReplacement(sign(), operatorTx);
    await pay();

    expect(await store.listClaimed([operatorTx, replacement])).toEqual([
      { digest, asset: USDC, depositAddress },
    ]);
  });

  it('lists the payment ids of a transaction, also of those it no longer sweeps', async () => {
    const { idBytes } = await pay();
    const operatorTx = await store.reserve(sign(), await listDue());
    await store.settle([operatorTx], { txHash: operatorTx.txHash });
    await pay();

    expect(await store.listPaymentIds(operatorTx)).toEqual([idBytes]);
  });

  describe('a transaction that was mined', () => {
    let payment: PaymentEntity;
    let operatorTx: OperatorTxEntity;

    beforeEach(async () => {
      payment = await pay();
      operatorTx = await store.reserve(sign(), await listDue());
    });

    const settle = (
      change: Partial<Parameters<SweepStore['settle']>[1]> = {},
    ): Promise<void> => store.settle([operatorTx], { txHash: operatorTx.txHash, ...change });

    it('keeps the payment pending, and is repeated in an hour if the money is not seen to move', async () => {
      await settle();

      expect(await listStatuses()).toEqual(['included']);
      expect(await listBalances()).toEqual([
        { attempts: 0, error: null, claimed: false, minutes: 60 },
      ]);
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'pending' });
    });

    it('is no failed try, however many failed before it', async () => {
      await updateBalances(`attempts = 5, last_error = 'frozen'`);

      await settle();

      expect(await listBalances()).toEqual([
        { attempts: 5, error: null, claimed: false, minutes: 60 },
      ]);
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'pending', exceptions: [] });
      expect(logs.map(({ message }) => message)).not.toContain('sweep_given_up');
    });

    it('keeps the payment pending until another look finds that a sweep would fail', async () => {
      await settle();
      await updateBalances('next_attempt_at = now()');
      const due = await listDue();

      await store.postpone(due);
      await store.moveToBack(due);
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'pending' });

      await store.fail(due.map((balance) => ({ ...balance, reason: 'frozen' })));
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'none' });
    });

    it('is repeated no sooner when the money was seen to move in a block that is not final', async () => {
      const sweep = sweepOf(payment, { txHash: operatorTx.txHash, status: 'detected' });
      await recordTransfers(dataSource, payment, sweep);

      await settle();

      expect(await listBalances()).toMatchObject([{ attempts: 0, minutes: 60 }]);
    });

    it('is repeated in an hour when only another asset was seen to move', async () => {
      const sweep = sweepOf(payment, { txHash: operatorTx.txHash, asset: ETH });
      await recordTransfers(dataSource, payment, sweep);

      await settle();

      expect(await reload(payment)).toMatchObject({ settlementStatus: 'pending' });
    });

    it('is repeated in an hour when the money was only seen to be refused', async () => {
      await recordTransfers(dataSource, payment, refusalOf(payment, { txHash: operatorTx.txHash }));

      await settle();

      expect(await listBalances()).toMatchObject([{ attempts: 0, minutes: 60 }]);
    });

    it('leaves nothing when the money was seen to move before', async () => {
      await recordTransfers(dataSource, payment, sweepOf(payment, { txHash: operatorTx.txHash }));

      await settle();

      expect(await listBalances()).toEqual([]);
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'forwarded' });
    });

    it('leaves another payment of the same transaction pending until it is seen to move as well', async () => {
      const other = await pay();
      const both = await store.reserve(sign({ nonce: '8' }), await listDue());
      await updateBalances(`operator_tx_id = '${both.id}'`);
      await recordTransfers(dataSource, payment, sweepOf(payment, { txHash: both.txHash }));

      await store.settle([both], { txHash: both.txHash });

      expect(await reload(payment)).toMatchObject({ settlementStatus: 'forwarded' });
      expect(await reload(other)).toMatchObject({ settlementStatus: 'pending' });
    });

    it('leaves money due that arrived while it was under way', async () => {
      await recordTransfers(
        dataSource,
        payment,
        sweepOf(payment, { txHash: operatorTx.txHash }),
        arrivalAt(payment, { blockNumber: '1002' }),
      );

      await settle();

      expect(await listBalances()).toEqual([
        { attempts: 0, error: null, claimed: false, minutes: 0 },
      ]);
    });

    it('counts as failed for all when it was reverted, and is repeated in an hour', async () => {
      await settle({ revertReason: 'out of gas' });

      expect(await listStatuses()).toEqual(['reverted']);
      expect(await listBalances()).toEqual([
        { attempts: 1, error: 'out of gas', claimed: false, minutes: 60 },
      ]);
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'none' });
    });

    it('retries without counting an attempt when no payment is to blame, backing off on repeat', async () => {
      await settle({
        revertReason: 'A coin changed before the sweep ran',
        revertCategory: 'item_changed',
      });

      expect(await listStatuses()).toEqual(['reverted']);
      expect(await listBalances()).toEqual([
        {
          attempts: 0,
          error: 'A coin changed before the sweep ran',
          claimed: false,
          minutes: 0,
        },
      ]);

      const second = await store.reserve(sign({ nonce: '8' }), await listDue());
      await store.settle([second], {
        txHash: second.txHash,
        revertReason: 'A coin changed before the sweep ran',
        revertCategory: 'item_changed',
      });

      const [afterRepeat] = await listBalances();
      expect(afterRepeat?.attempts).toBe(0);
      expect(afterRepeat?.error).toBe('A coin changed before the sweep ran');
      expect(afterRepeat?.minutes).toBeGreaterThanOrEqual(1);
    });

    it.each([
      ['1 second', 1],
      ['10 minutes', 10],
      ['9 days', 60],
    ])(
      'counts no attempt when the chain was too busy, and waits when the payment is %s old',
      async (age, minutes) => {
        await updateBalances(`waiting_since = now() - interval '${age}'`);

        await settle({ revertReason: 'too busy', revertCategory: 'chain_busy' });

        expect(await listStatuses()).toEqual(['reverted']);
        expect(await listBalances()).toEqual([
          { attempts: 0, error: 'too busy', claimed: false, minutes },
        ]);
      },
    );

    it('is the last one after the third failure, as each costs gas', async () => {
      await updateBalances('attempts = 2');

      await settle({ revertReason: 'out of gas' });

      expect(await listBalances()).toMatchObject([{ attempts: 3, minutes: null }]);
      expect(await reload(payment)).toMatchObject({ exceptions: ['forward_failed'] });
      expect(logs).toContainEqual(expect.objectContaining({ message: 'sweep_given_up' }));
    });

    describe('and failed for two payments counts against neither', () => {
      beforeEach(async () => {
        await pay();
        await pay();
        operatorTx = await store.reserve(sign({ nonce: '9' }), await listDue());
      });

      it.each([
        ['when one of them may have caused it', {}],
        ['when one of them changed on the chain', { revertCategory: 'item_changed' }],
      ] as const)('and splits them %s', async (_, change) => {
        await settle({ revertReason: 'atomic abort', ...change });

        const released = { attempts: 0, maxBatchSize: 1, lastError: 'atomic abort' };
        expect(await listDue()).toMatchObject([released, released]);
        expect(await listStatuses()).toEqual(['signed', 'reverted']);
        expect(logs).toContainEqual(
          expect.objectContaining({ message: 'sweep_bisected', balances: 2, next_batch_size: 1 }),
        );
      });

      it('and keeps them together when the chain was too busy, for as long as the newer one waited', async () => {
        const [newer] = operatorTx.digests;
        await dataSource.query(
          `UPDATE unswept_balances
           SET waiting_since = now() - CASE digest WHEN $1 THEN 10 ELSE 40 END * interval '1 minute'`,
          [newer],
        );

        await settle({ revertReason: 'too busy', revertCategory: 'chain_busy' });

        const released = { attempts: 0, error: 'too busy', claimed: false, minutes: 10 };
        const balances = await listBalances();
        expect(balances.filter(({ claimed }) => !claimed)).toEqual([released, released]);

        await updateBalances('next_attempt_at = now()');
        const whole = { maxBatchSize: null };
        expect(await listDue()).toMatchObject([whole, whole]);
      });
    });

    it('settles the other transactions of its nonce', async () => {
      const replacement = await store.reserveReplacement(sign(), operatorTx);

      await store.settle([operatorTx, replacement], { txHash: replacement.txHash });

      expect(await listStatuses()).toEqual(['replaced', 'included']);
      expect(await listBalances()).toMatchObject([{ claimed: false, minutes: 60 }]);
    });
  });

  describe('transactions whose block a reorg dropped', () => {
    const listInFlightHashes = async (): Promise<string[]> =>
      (await store.listInFlight()).map(({ txHash }) => txHash);

    const settle = async (
      ...[operatorTx, change]: [OperatorTxEntity, Partial<Parameters<SweepStore['settle']>[1]>?]
    ): Promise<void> => store.settle([operatorTx], { txHash: operatorTx.txHash, ...change });

    it('are under way again from the next nonce on, with all their versions', async () => {
      const [kept, first, later] = [
        await store.reserve(sign({ nonce: '6' }), []),
        await store.reserve(sign({ nonce: '7' }), []),
        await store.reserve(sign({ nonce: '10' }), []),
      ];
      await store.recordBroadcast(first);
      const second = await store.reserveReplacement(sign({ nonce: '7' }), first);
      await store.settle([kept], { txHash: kept.txHash });
      await store.settle([first, second], { txHash: second.txHash });
      await settle(later, { revertReason: 'out of gas' });

      expect(await store.reopen(SIGNER, 7n)).toBe(true);

      expect((await listInFlightHashes()).toSorted()).toEqual(
        [first, second, later].map(({ txHash }) => txHash).toSorted(),
      );
      expect(await store.listInFlight()).toMatchObject(
        Array.from({ length: 3 }, () => ({ status: 'signed', broadcastAt: null })),
      );
    });

    it('are none for a nonce that is not used yet, another wallet or another network', async () => {
      await settle(await store.reserve(sign(), []));
      await store.expire([await store.reserve(sign({ nonce: '8' }), [])], 'refused');

      expect(await store.reopen(SIGNER, 8n)).toBe(false);
      expect(await store.reopen(`0x${'0e'.repeat(20)}`, 7n)).toBe(false);
      expect(await createStore('eip155:1').reopen(SIGNER, 7n)).toBe(false);

      expect(await listStatuses()).toEqual(['included', 'expired']);
    });

    it('take their balances again', async () => {
      const payment = await pay();
      const operatorTx = await store.reserve(sign(), await listDue());
      await settle(operatorTx);
      await updateBalances('next_attempt_at = now()');

      await store.reopen(SIGNER, 7n);

      expect(await listDue()).toEqual([]);
      expect(await store.listClaimed([operatorTx])).toMatchObject([{ digest: payment.digest }]);
      expect(await reload(payment)).toMatchObject({ settlementStatus: 'pending' });
    });

    it('take no balance that another transaction sweeps by now', async () => {
      await pay();
      const first = await store.reserve(sign({ nonce: '7' }), await listDue());
      await settle(first);
      await updateBalances('next_attempt_at = now()');
      const second = await store.reserve(sign({ nonce: '8' }), await listDue());

      await store.reopen(SIGNER, 7n);

      expect(await store.listClaimed([first])).toEqual([]);
      expect(await store.listClaimed([second])).toHaveLength(1);
    });

    it('count a failure once, however often they are mined', async () => {
      const { digest } = await pay();
      const operatorTx = await store.reserve(sign(), await listDue());
      await settle(operatorTx, { itemFailures: [{ digest, asset: USDC, reason: 'paused' }] });

      await store.reopen(SIGNER, 7n);
      await settle(operatorTx, { revertReason: 'out of gas' });

      expect(await listBalances()).toMatchObject([{ attempts: 1, error: 'paused' }]);
    });
  });

  it('counts a failure only for the balances it names', async () => {
    const payment = await pay({ amount: '100' });
    await recordTransfers(dataSource, payment, arrivalAt(payment, { asset: ETH, amount: '200' }));
    await pay({ amount: '300' });
    const thresholds = new Map([[USDC, 100n], [ETH, 100n]]);
    const operatorTx = await store.reserve(sign(), await listDue({ thresholds }));

    await store.settle([operatorTx], {
      txHash: operatorTx.txHash,
      itemFailures: [{ digest: payment.digest, asset: USDC, reason: 'paused' }],
    });

    expect(await listBalances()).toMatchObject([
      { attempts: 1, error: 'paused', minutes: 60 },
      { attempts: 0, error: null, minutes: 60 },
      { attempts: 0, error: null, minutes: 60 },
    ]);
  });

  it('does not count a transaction that expired', async () => {
    const payment = await pay();
    const operatorTx = await store.reserve(sign(), await listDue());

    await store.expire([operatorTx], 'refused', 120);

    expect(await listStatuses()).toEqual(['expired']);
    expect(await listBalances()).toEqual([
      { attempts: 0, error: 'refused', claimed: false, minutes: 2 },
    ]);
    expect(await reload(payment)).toMatchObject({ settlementStatus: 'none' });
  });

  it('leaves nothing of a transaction that expired because somebody else swept the money', async () => {
    const payment = await pay();
    const operatorTx = await store.reserve(sign(), await listDue());
    await recordTransfers(dataSource, payment, sweepOf(payment));

    await store.expire([operatorTx], 'refused');

    expect(await listBalances()).toEqual([]);
    expect(await reload(payment)).toMatchObject({ settlementStatus: 'forwarded' });
  });

  it.each<[string, (balances: readonly DueBalance[]) => Promise<void>]>([
    ['counting a failure', (due) => store.fail(due.map((one) => ({ ...one, reason: 'frozen' })))],
    ['looking again later', (due) => store.postpone(due)],
    ['moving to the back', (due) => store.moveToBack(due)],
  ])('changes no balance by %s once a transaction takes it', async (_, change) => {
    await pay();
    await updateBalances(`next_attempt_at = now() - interval '1 hour'`);
    const due = await listDue();
    await store.reserve(sign(), due);

    await change(due);

    expect(await listBalances()).toEqual([
      { attempts: 0, error: null, claimed: true, minutes: -60 },
    ]);
  });

  describe.each([
    ['1 second', 1],
    ['3 hours', 180],
    ['9 days', 24 * 60],
  ])('a balance that waits for %s', (age, minutes) => {
    let due: DueBalance[];

    beforeEach(async () => {
      await pay();
      due = await listDue();
      await updateBalances(`waiting_since = now() - interval '${age}'`);
    });

    it(`is looked at again in ${String(minutes)} minutes`, async () => {
      await store.postpone(due);

      expect(await listBalances()).toEqual([{ attempts: 0, error: null, claimed: false, minutes }]);
    });

    it(`is tried again in ${String(minutes)} minutes when a sweep would fail`, async () => {
      await store.fail(due.map((balance) => ({ ...balance, reason: 'frozen' })));

      expect(await listBalances()).toEqual([
        { attempts: 1, error: 'frozen', claimed: false, minutes },
      ]);
    });
  });

  it('never gives up on a sweep that would fail, as a try costs nothing', async () => {
    const payment = await pay();
    const due = await listDue();
    await updateBalances('attempts = 1000');

    await store.fail(due.map((balance) => ({ ...balance, reason: 'frozen' })));

    expect(await listBalances()).toMatchObject([{ attempts: 1001, minutes: 1 }]);
    expect(await reload(payment)).toMatchObject({ exceptions: ['forward_failed'] });
  });

  describe('fair 80/20 fresh-vs-retry scheduling and non-blocking recovery helpers', () => {
    it('gives fresh balances 80% of slots even when many retries have older next_attempt_at', async () => {
      const retries = await Promise.all(Array.from({ length: 15 }, () => pay()));
      await dataSource.query(
        `UPDATE unswept_balances
           SET attempts = 2,
               next_attempt_at = now() - interval '2 hours'
         WHERE digest = ANY($1::bytea[])`,
        [retries.map((p) => p.digest)],
      );

      const fresh = await Promise.all(Array.from({ length: 15 }, () => pay()));
      await dataSource.query(
        `UPDATE unswept_balances
           SET attempts = 0,
               next_attempt_at = now() - interval '1 minute'
         WHERE digest = ANY($1::bytea[])`,
        [fresh.map((p) => p.digest)],
      );

      const due = await listDue({ limit: 10 });
      expect(due).toHaveLength(10);
      const freshCount = due.filter((b) => b.attempts === 0).length;
      const retryCount = due.filter((b) => b.attempts > 0).length;
      expect(freshCount).toBe(8);
      expect(retryCount).toBe(2);
    });

    it('frees the balances of a cancelled transaction, with half the batch size', async () => {
      await pay();
      await pay();
      const due = await listDue();
      const original = await store.reserve(sign({ nonce: '0' }), due);
      const cancelTx = await store.reserveReplacement(
        { ...sign({ nonce: '0' }), feeCap: '21' },
        original,
        'cancel',
      );

      await store.settleCancelled([original, cancelTx], cancelTx.txHash, 'stuck nonce cancelled');

      expect(await listStatuses()).toEqual(['replaced', 'included']);
      const rows = await dataSource.getRepository(UnsweptBalanceEntity).find();
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.operatorTxId === null && r.maxBatchSize === 1)).toBe(true);
    });

    it('expireForBisection halves max_batch_size and leaves attempts untouched', async () => {
      await pay();
      await pay();
      await pay();
      await pay();
      const due = await listDue();
      const tx = await store.reserve(sign({ nonce: '0' }), due);

      await store.expireForBisection([tx], 'mempool rejected');

      const rows = await dataSource.getRepository(UnsweptBalanceEntity).find();
      expect(rows.every((r) => r.operatorTxId === null && r.maxBatchSize === 2 && r.attempts === 0)).toBe(
        true,
      );
    });

    it('expireAfterLifetime retries urgently once then backs off with LOOK_AGAIN', async () => {
      await pay();
      const firstTx = await store.reserve(sign(), await listDue());
      await store.expireAfterLifetime([firstTx], 'blockhash expired');

      const [afterFirst] = await dataSource.getRepository(UnsweptBalanceEntity).find();
      expect(afterFirst?.attempts).toBe(0);
      expect(afterFirst?.lastError).toBe('blockhash expired');
      expect((afterFirst?.nextAttemptAt?.getTime() ?? 0)).toBeLessThanOrEqual(Date.now() + 1_000);

      const secondTx = await store.reserve(sign(), await listDue());
      await store.expireAfterLifetime([secondTx], 'blockhash expired');

      const [afterSecond] = await dataSource.getRepository(UnsweptBalanceEntity).find();
      expect((afterSecond?.nextAttemptAt?.getTime() ?? 0)).toBeGreaterThan(Date.now() + 30_000);
    });

    it('sets a balance aside with no next attempt and records forward_failed', async () => {
      const payment = await pay();
      const due = await listDue();

      await store.quarantine(due.map((b) => ({ ...b, reason: 'signing policy mismatch' })));

      const [row] = await dataSource.getRepository(UnsweptBalanceEntity).find();
      expect(row?.nextAttemptAt).toBeNull();
      expect(row?.lastError).toBe('signing policy mismatch');
      expect(await reload(payment)).toMatchObject({ exceptions: ['forward_failed'] });
    });

    it('recordBatchExhausted backs off with last_error without blaming the payment attempts', async () => {
      await pay();
      const due = await listDue();

      await store.recordBatchExhausted(due, '5 BullMQ attempts exhausted');

      const [row] = await dataSource.getRepository(UnsweptBalanceEntity).find();
      expect(row?.attempts).toBe(0);
      expect(row?.lastError).toBe('5 BullMQ attempts exhausted');
      expect((row?.nextAttemptAt?.getTime() ?? 0)).toBeGreaterThan(Date.now() + 30_000);
    });
  });
});
