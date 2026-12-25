import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DASHBOARD_ORIGIN,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
} from '../../../test/api.js';
import { DATABASE_URL } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';

const OTHER_SITE = 'https://shop.example';

describe('the api while Postgres is away', () => {
  let network: UnreliableNetwork;
  let api: TestApi;

  beforeAll(async () => {
    const proxied = await UnreliableNetwork.before(DATABASE_URL);
    network = proxied.network;
    api = await startApi({ DATABASE_URL: proxied.url });
  });

  afterAll(async () => {
    await api.close();
    await network.close();
  });

  it('asks the caller to come back in a few seconds, and answers then', async () => {
    const { owner } = await api.openMerchant();
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    network.goDown();

    const answer = await owner.get('/v2/merchants/me');

    expect(answer.status).toBe(503);
    expect(answer.headers['retry-after']).toBe('5');
    expect(answer.body).toMatchObject({ error: { code: 'service_unavailable' } });
    network.comeUp();
    expect((await owner.get('/v2/merchants/me')).status).toBe(200);
  });
});

describe('the api over HTTP', () => {
  let api: TestApi;

  beforeAll(async () => {
    api = await startApi();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await api.close();
  });

  describe('every answer', () => {
    it('has a request id, and nothing that says what runs here', async () => {
      const { headers } = await api.anonymous.get('/livez');

      expect(headers['x-request-id']).toMatch(/^req_/);
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers).not.toHaveProperty('x-powered-by');
    });

    it('leaves its connection open for longer than Google uses one again', async () => {
      const { headers } = await fetch(new URL('/livez', await api.app.getUrl()));
      const [, seconds] = /^timeout=(\d+)$/.exec(headers.get('keep-alive') ?? '') ?? [];

      expect(Number(seconds)).toBeGreaterThan(600);
    });

    it.each([
      ['a body over 16 KiB', JSON.stringify({ id: 'x'.repeat(17_000) }), 413, 'request_too_large'],
      ['a body that is not JSON', '{"id":', 400, 'invalid_request'],
      ['a body that is a list', '[]', 400, 'invalid_request'],
      ['a body that is a word', '"id"', 400, 'invalid_request'],
    ])('explains what is wrong with %s', async (_case, body, status, code) => {
      const sent = api.anonymous
        .post('/v2/auth/session')
        .set('content-type', 'application/json')
        .send(body);

      const refusal = await refusalOf(sent, status);

      expect(refusal).toMatchObject({ code, request_id: expect.stringMatching(/^req_/) as string });
    });

    it('says so when no body was sent, or one of another type', async () => {
      const send = () => api.anonymous.post('/v2/auth/session');
      const text = send().set('content-type', 'text/plain').send('family');

      for (const sent of [send(), text]) {
        expect((await refusalOf(sent, 400)).message).toContain('Send a JSON object');
      }
    });

    it.each([
      ['our code', 500, 'internal_error', () => vi.spyOn(api.dataSource.manager, 'query')],
      ['Valkey', 503, 'service_unavailable', () => vi.spyOn(api.redis, 'exists')],
    ])('tells our log why %s failed, and nobody else', async (_part, status, code, read) => {
      const { token } = await api.signIn();
      read().mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3'));
      const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

      const answer = await api
        .withHeaders({ Authorization: `Bearer ${token}` })
        .get('/v2/merchants/me');

      expect(answer.status).toBe(status);
      expect(answer.text).toContain(code);
      expect(answer.text).not.toContain('ECONNREFUSED');
      expect(log.mock.calls.join()).toContain('connect ECONNREFUSED 10.1.2.3');
    });
  });

  describe('routes', () => {
    it.each(['/V2/auth/nonce', '/v2/auth/NONCE', '/v2/auth/nonce/'])(
      'answer only on their exact path, as Cloudflare limits them, so not on %s',
      async (path) => {
        const { code } = await refusalOf(
          api.withHeaders({ Origin: DASHBOARD_ORIGIN }).get(path),
          404,
        );

        expect(code).toBe('not_found');
      },
    );

    it.each(['/docs', '/api', '/swagger'])('do not include a page at %s', async (path) => {
      expect((await api.anonymous.get(path)).status).toBe(404);
    });

    it.each([
      ['post', '/v2/orders'],
      ['get', '/v2/orders'],
      ['get', '/v2/orders/abc'],
      ['get', '/v2/quotes'],
      ['get', '/v2/minimums'],
      ['get', '/v2/risk/destination'],
      ['post', '/v2/payments/abc/recover'],
      ['post', '/v2/webhook-endpoints/abc/enable'],
    ] as const)('do not include %s %s', async (method, path) => {
      expect((await api.anonymous[method](path)).status).toBe(404);
    });
  });

  describe('a browser on another site', () => {
    const preflight = async (origin: string, method: string, path: string, headers = '') => {
      const { headers: allowed } = await api
        .withHeaders({
          Origin: origin,
          'Access-Control-Request-Method': method,
          'Access-Control-Request-Headers': headers,
        })
        .options(path);
      return {
        origin: allowed['access-control-allow-origin'],
        headers: allowed['access-control-allow-headers'] ?? '',
      };
    };

    it.each([
      ['POST', '/v2/payments'],
      ['GET', '/v2/payments/zkpay1abc'],
      ['GET', '/v2/transfers'],
      ['GET', '/v2/registry'],
      ['GET', '/v2/openapi.json'],
    ])('may %s %s, but not with a key or a session', async (method, path) => {
      const allowed = await preflight(OTHER_SITE, method, path, 'content-type,idempotency-key');

      expect(allowed.origin).toBe('*');
      expect(allowed.headers).toContain('Idempotency-Key');
      expect(allowed.headers).not.toContain('Authorization');
    });

    it.each([
      ['GET', '/v2/payments'],
      ['POST', '/v2/payments/zkpay1abc/resolution'],
      ['GET', '/v2/merchants/me'],
      ['POST', '/v2/auth/session'],
      ['DELETE', '/v2/api-keys/1'],
    ])('may not %s %s', async (method, path) => {
      expect((await preflight(OTHER_SITE, method, path)).origin).toBeUndefined();
    });

    it.each([
      ['GET', '/v2/merchants/me'],
      ['POST', '/v2/payments'],
    ])('may %s %s with a session when it is our dashboard', async (method, path) => {
      const allowed = await preflight(DASHBOARD_ORIGIN, method, path, 'authorization');

      expect(['*', DASHBOARD_ORIGIN]).toContain(allowed.origin);
      expect(allowed.headers).toContain('Authorization');
    });

    it('can read the answer itself, with the headers it needs', async () => {
      const { headers } = await api.withHeaders({ Origin: OTHER_SITE }).get('/v2/registry');

      expect(headers['access-control-allow-origin']).toBe('*');
      expect((headers['access-control-expose-headers'] ?? '').split(',')).toEqual(
        expect.arrayContaining(['Retry-After', 'ETag', 'Idempotent-Replayed']),
      );
    });
  });

  describe('health checks', () => {
    it('say which version runs', async () => {
      const health = await bodyOf<Body>(api.anonymous.get('/livez'), 200);

      expect(health).toEqual({ status: 'ok', role: 'api', version: 'dev-local' });
    });

    it('pass when the stores answer', async () => {
      const readiness = await bodyOf<Body>(api.anonymous.get('/readyz'), 200);

      expect(readiness).toMatchObject({
        status: 'ready',
        checks: { postgres: { ok: true }, redis: { ok: true } },
      });
    });

    it('name the store that fails, without the message of its driver', async () => {
      vi.spyOn(api.redis, 'ping').mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3'));

      const readiness = await bodyOf<Body>(api.anonymous.get('/readyz'), 503);

      expect(readiness).toMatchObject({ status: 'not_ready' });
      expect(readiness['checks']).toEqual({ postgres: { ok: true }, redis: { ok: false } });
    });
  });

  describe('reference documents', () => {
    it('include the registry, byte for byte with its hash', async () => {
      const { text, headers } = await api.anonymous.get('/v2/registry');

      expect(text).toBe(api.runtime.registry.rawBytes.toString());
      expect(headers['x-zkpay-registry-sha256']).toBe(
        createHash('sha256').update(text, 'utf8').digest('hex'),
      );
    });

    it('include the committed OpenAPI document', async () => {
      const committed = readFileSync(new URL('../openapi.json', import.meta.url), 'utf8');

      const { text, headers } = await api.anonymous.get('/v2/openapi.json');

      expect(text).toBe(committed);
      expect(headers['content-type']).toMatch(/^application\/json/);
    });

    it.each(['/v2/registry', '/v2/openapi.json'])(
      'are not sent again to a client that has them: %s',
      async (path) => {
        const { headers } = await api.anonymous.get(path);

        const again = await api.withHeaders({ 'If-None-Match': headers['etag'] ?? '' }).get(path);

        expect(again.status).toBe(304);
      },
    );
  });
});
