import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sendDuring } from '../../../../test/concurrent-writers.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { countWakeUps } from '../../../../test/wake-ups.js';
import {
  insertDelivery,
  insertEndpoint,
  insertEvent,
  insertMerchant,
  readDelivery,
} from '../../../../test/webhooks.js';
import { EventEntity, WebhookEndpointEntity, openPing, type Ping } from '../index.js';
import {
  createOwnerScope,
  deleteOwnerEndpoint,
  deleteUnverifiedEndpoint,
  getOwnerEndpoint,
  insertOwnerEndpoint,
  pingOwnerEndpoint,
  updateOwnerEndpoint,
  type OwnerScope,
} from './index.js';

const URL = 'https://hooks.example.com/zkpay';
const NEW_URL = 'https://hooks.example.com/new';

describe('webhook endpoints of a merchant', () => {
  let dataSource: DataSource;
  let scope: OwnerScope;

  const scopeOf = (merchantId: string): OwnerScope =>
    createOwnerScope({ merchantId, role: 'owner', via: 'session' });

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    scope = scopeOf(await insertMerchant(dataSource));
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const insert = (change: Partial<WebhookEndpointEntity> = {}): Promise<WebhookEndpointEntity> =>
    insertEndpoint(dataSource, { merchantId: scope.merchantId, url: URL, ...change });

  const read = (id: string): Promise<WebhookEndpointEntity> =>
    dataSource.manager.findOneByOrFail(WebhookEndpointEntity, { id });

  const add = (): Promise<WebhookEndpointEntity | null> =>
    dataSource.transaction((manager) =>
      insertOwnerEndpoint(manager, scope, { url: URL, types: ['payment.confirmed'] }),
    );

  it('take no events before their URL has answered', async () => {
    expect(await add()).toMatchObject({
      merchantId: scope.merchantId,
      url: URL,
      types: ['payment.confirmed'],
      status: 'verifying',
    });
  });

  it('are at most 20, even when many are added at once', async () => {
    const deleted = await add();
    await deleteOwnerEndpoint(dataSource.manager, scope, deleted?.id ?? '');

    const added = await Promise.all(Array.from({ length: 24 }, add));

    expect(added.filter((endpoint) => endpoint !== null)).toHaveLength(20);
  });

  describe('changing one', () => {
    it('writes only what was asked for', async () => {
      const { id } = await insert({ types: ['payment.seen'] });
      const failingSince = new Date('2026-01-01T00:00:00Z');
      await dataSource.manager.update(WebhookEndpointEntity, { id }, { failingSince });

      const changed = await updateOwnerEndpoint(dataSource.manager, scope, id, { types: null });

      expect(changed).toMatchObject({ url: URL, pendingUrl: null, types: null, failingSince });
    });

    it('keeps the URL and stages event types until the new URL has answered', async () => {
      const { id } = await insert({ types: ['payment.seen'] });

      expect(
        await updateOwnerEndpoint(dataSource.manager, scope, id, {
          url: NEW_URL,
          types: ['payment.confirmed'],
        }),
      ).toMatchObject({
        url: URL,
        pendingUrl: NEW_URL,
        types: ['payment.seen'],
        pendingTypes: ['payment.confirmed'],
        pendingTypesSet: true,
      });
    });

    it('stages null types (all events) when combined with a new URL', async () => {
      const { id } = await insert({ types: ['payment.seen'] });

      expect(
        await updateOwnerEndpoint(dataSource.manager, scope, id, { url: NEW_URL, types: null }),
      ).toMatchObject({
        url: URL,
        pendingUrl: NEW_URL,
        types: ['payment.seen'],
        pendingTypes: null,
        pendingTypesSet: true,
      });
    });

    it('gives up a URL and staged types when the owner goes back to the one in use', async () => {
      const { id } = await insert({
        types: ['payment.seen'],
        pendingUrl: NEW_URL,
        pendingTypes: ['payment.confirmed'],
        pendingTypesSet: true,
      });

      expect(await updateOwnerEndpoint(dataSource.manager, scope, id, { url: URL })).toMatchObject({
        url: URL,
        pendingUrl: null,
        types: ['payment.seen'],
        pendingTypes: null,
        pendingTypesSet: false,
      });
    });

    it('does nothing to one that was deleted or belongs to someone else', async () => {
      for (const { id } of [await insert({ deletedAt: new Date() }), await insertEndpoint(dataSource)]) {
        expect(
          await updateOwnerEndpoint(dataSource.manager, scope, id, {
            types: ['payment.confirmed'],
          }),
        ).toBeNull();
        expect((await read(id)).types).toBeNull();
      }
    });
  });

  describe('deleting one', () => {
    it('ends what is still open for it, pings too', async () => {
      const endpoint = await insert();
      const event = await insertEvent(dataSource, { merchantId: scope.merchantId });
      const delivery = await insertDelivery(dataSource, event, endpoint);
      const ping = await openPing(dataSource.manager, endpoint, URL);

      expect(await deleteOwnerEndpoint(dataSource.manager, scope, endpoint.id)).toBe(true);

      expect(await getOwnerEndpoint(dataSource.manager, scope, endpoint.id)).toBeNull();
      expect((await readDelivery(dataSource, delivery))?.status).toBe('failed');
      expect((await readDelivery(dataSource, ping))?.status).toBe('failed');
    });

    it('does nothing to one that was deleted before or belongs to someone else', async () => {
      const deleted = await insert({ deletedAt: new Date('2026-01-01T00:00:00Z') });
      for (const { id, deletedAt } of [deleted, await insertEndpoint(dataSource)]) {
        expect(await deleteOwnerEndpoint(dataSource.manager, scope, id)).toBe(false);
        expect((await read(id)).deletedAt).toEqual(deletedAt);
      }
    });

    it('spares one that answered while its owner was told that it did not', async () => {
      const [verifying, active] = [await insert({ status: 'verifying' }), await insert()];

      await deleteUnverifiedEndpoint(dataSource.manager, scope, verifying.id);
      await deleteUnverifiedEndpoint(dataSource.manager, scope, active.id);

      expect(await getOwnerEndpoint(dataSource.manager, scope, verifying.id)).toBeNull();
      expect(await getOwnerEndpoint(dataSource.manager, scope, active.id)).not.toBeNull();
    });
  });

  describe('pinging one', () => {
    const ping = (id: string): Promise<Ping | null> =>
      dataSource.transaction((manager) => pingOwnerEndpoint(manager, scope, id));

    it('sends an event of its own to the URL in use, and to no other endpoint', async () => {
      const endpoint = await insert({ pendingUrl: NEW_URL });

      const pinged = (await ping(endpoint.id)) as Ping;

      const event = await dataSource.manager.findOneByOrFail(EventEntity, { id: pinged.eventId });
      expect(event).toMatchObject({
        seq: pinged.eventSeq,
        type: 'webhook.ping',
        merchantId: scope.merchantId,
        data: { merchant_id: scope.merchantId, endpoint_id: endpoint.id },
        fannedOutAt: event.createdAt,
      });
      const delivery = await readDelivery(dataSource, pinged);
      expect(delivery).toMatchObject({ pingUrl: URL, status: 'pending' });
      expect(delivery?.receiver).not.toBe(endpoint.id);
    });

    it('wakes the relay', async () => {
      const { id } = await insert();

      expect(await countWakeUps(() => ping(id))).toBe(1);
    });

    it('does nothing to one that belongs to someone else', async () => {
      const { id } = await insertEndpoint(dataSource);

      expect(await ping(id)).toBeNull();
    });

    it('sends nothing to one that is being deleted at that moment', async () => {
      const { id } = await insert();

      const [pinged] = await sendDuring(
        dataSource,
        (manager) => deleteOwnerEndpoint(manager, scope, id),
        [() => ping(id)],
      );

      expect(pinged).toBeNull();
    });
  });
});
