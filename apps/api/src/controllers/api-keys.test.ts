import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';

interface ListedKey {
  readonly id: string;
  readonly name: string;
  readonly last_used_at: string | null;
  readonly revoked_at: string | null;
}

interface CreatedKey extends ListedKey {
  readonly key: string;
  readonly prefix: string;
}

describe('API keys', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
  });

  afterAll(async () => {
    await api.close();
  });

  const createKey = async (change: Body = {}): Promise<CreatedKey> => {
    const key = { name: 'Shop server', scopes: ['payments:read'], test_mode: true, ...change };
    return bodyOf<CreatedKey>(
      merchant.owner.post('/v2/api-keys', {
        ...key,
        ...(await merchant.owner.sign('api_key.create', key)),
      }),
      201,
    );
  };

  const listKeys = async ({ owner } = merchant): Promise<ListedKey[]> => {
    const { data } = await bodyOf<{ data: ListedKey[] }>(owner.get('/v2/api-keys'), 200);
    return data;
  };

  const readKey = async (id: string): Promise<ListedKey | undefined> =>
    (await listKeys()).find((key) => key.id === id);

  const useKey = ({ key }: CreatedKey): Caller =>
    api.withHeaders({ Authorization: `Bearer ${key}` });

  const setLastUse = (id: string, secondsAgo: number) =>
    api.dataSource.query(
      `UPDATE api_keys SET last_used_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [id, secondsAgo],
    );

  it('are shown whole only when they are created', async () => {
    const created = await createKey();

    expect(created.key).toMatch(new RegExp(`^zk_test_${created.prefix}_[0-9A-Za-z]{32}$`));
    expect((await useKey(created).get('/v2/payments')).status).toBe(200);
    const [listed] = await listKeys();
    expect(listed).toMatchObject({ id: created.id, name: 'Shop server', revoked_at: null });
    expect(JSON.stringify(listed)).not.toContain(created.key.slice(-32));
  });

  it('are kept only as a hash', async () => {
    const { id, key } = await createKey();

    const [row] = await api.dataSource.query<{ isHash: boolean; text: string }[]>(
      `SELECT secret_hash = sha256(convert_to($2, 'UTF8')) AS "isHash", k::text AS text
       FROM api_keys k WHERE id = $1`,
      [id, key],
    );

    expect(row?.isHash).toBe(true);
    expect(row?.text).not.toContain(key.slice(-32));
  });

  it('work both when two are created at the same time', async () => {
    const created = await Promise.all([createKey(), createKey({ scopes: ['payments:write'] })]);

    expect((await listKeys()).map(({ id }) => id)).toEqual(
      expect.arrayContaining(created.map(({ id }) => id)),
    );
  });

  it('are listed only for their merchant', async () => {
    await createKey({ name: 'Mine' });
    const other = await api.openMerchant();

    expect((await listKeys(other)).map(({ name }) => name).toSorted()).toEqual([
      'Starter live key',
      'Starter test key',
    ]);
  });

  it.each([
    ['no scope', { scopes: [] }, 'scopes'],
    ['an unknown scope', { scopes: ['payments:delete'] }, 'scopes[0]'],
    ['a name that is too long', { name: 'x'.repeat(65) }, 'name'],
    ['no mode', { test_mode: undefined }, 'test_mode'],
    ['an unknown field', { expires_at: '2027-01-01' }, 'expires_at'],
  ])('are not created with %s', async (_case, change, param) => {
    const key = { name: 'Shop server', scopes: ['payments:read'], test_mode: true, ...change };

    expect(await refusalOf(merchant.owner.post('/v2/api-keys', key), 400)).toMatchObject({
      code: 'invalid_request',
      param,
    });
  });

  describe('revoking one', () => {
    it('stops it at once', async () => {
      const created = await createKey();

      expect((await merchant.owner.delete(`/v2/api-keys/${created.id}`)).status).toBe(204);

      expect((await useKey(created).get('/v2/payments')).status).toBe(401);
      expect((await readKey(created.id))?.revoked_at).not.toBeNull();
    });

    it('twice keeps the first time', async () => {
      const { id } = await createKey();
      await merchant.owner.delete(`/v2/api-keys/${id}`);
      await api.dataSource.query(
        `UPDATE api_keys SET revoked_at = '2026-01-01T00:00:00Z' WHERE id = $1`,
        [id],
      );

      expect((await merchant.owner.delete(`/v2/api-keys/${id}`)).status).toBe(204);

      expect((await readKey(id))?.revoked_at).toBe('2026-01-01T00:00:00Z');
    });

    it("is refused for another merchant's key, which goes on working", async () => {
      const created = await createKey();
      const other = await api.openMerchant();

      expect((await other.owner.delete(`/v2/api-keys/${created.id}`)).status).toBe(404);

      expect((await useKey(created).get('/v2/payments')).status).toBe(200);
    });

    it('keeps the time of a use that is recorded at the same moment', async () => {
      const { id } = await createKey();

      const [revoked] = await sendDuring(
        api.dataSource,
        (manager) =>
          manager.query(`UPDATE api_keys SET last_used_at = '2026-01-01T00:00:00Z' WHERE id = $1`, [
            id,
          ]),
        [() => merchant.owner.delete(`/v2/api-keys/${id}`)],
      );

      expect(revoked?.status).toBe(204);
      expect(await readKey(id)).toMatchObject({
        last_used_at: '2026-01-01T00:00:00Z',
        revoked_at: expect.any(String) as string,
      });
    });
  });

  describe('the time of the last use', () => {
    it('is written before the answer when the last one is over a minute ago', async () => {
      const created = await createKey();
      await setLastUse(created.id, 120);
      const before = (await readKey(created.id))?.last_used_at ?? '';

      await bodyOf(useKey(created).get('/v2/payments'), 200);

      const after = (await readKey(created.id))?.last_used_at ?? '';
      expect(Date.parse(after) - Date.parse(before)).toBeGreaterThan(60_000);
    });

    it('is not written again within a minute', async () => {
      const created = await createKey();
      await setLastUse(created.id, 5);
      const before = await readKey(created.id);
      const query = vi.spyOn(api.dataSource.manager, 'query');

      await bodyOf(useKey(created).get('/v2/payments'), 200);

      const writes = query.mock.calls.filter(([sql]) => sql.includes('UPDATE api_keys'));
      query.mockRestore();
      expect(writes).toEqual([]);
      expect(await readKey(created.id)).toEqual(before);
    });

    it('does not hold up the request when the row is locked', async () => {
      const created = await createKey();
      const startedAt = Date.now();

      await api.dataSource.transaction(async (manager) => {
        await manager.query('SELECT 1 FROM api_keys WHERE id = $1 FOR UPDATE', [created.id]);
        await bodyOf(useKey(created).get('/v2/payments'), 200);
      });

      expect(Date.now() - startedAt).toBeLessThan(4_000);
    });
  });
});
