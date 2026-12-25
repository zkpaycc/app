import type { OpenAPIObject } from '@nestjs/swagger';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from './generate.js';

function sentencesIn(node: unknown): string[] {
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) =>
    typeof value === 'string' && ['summary', 'description', 'name'].includes(key)
      ? [value]
      : sentencesIn(value),
  );
}

describe('buildOpenApiDocument', () => {
  let document: OpenAPIObject;

  beforeAll(async () => {
    document = await buildOpenApiDocument();
  });

  it('says what zkpay is and where the guides are, for a reader who finds this document first', () => {
    expect(document.info.description).toMatch(
      /^zkpay is software for taking crypto payments\. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money\. /,
    );
    expect(document.externalDocs?.url).toBe('https://docs.zkpay.cc');
  });

  it('says that there is no separate server for tests', () => {
    expect(document.servers).toEqual([
      {
        url: 'https://api.zkpay.cc',
        description:
          'The only server. A `zk_test_` key works with test networks, a `zk_live_` key with main networks.',
      },
    ]);
  });

  describe('what a caller needs for each route', () => {
    type Requirement = Record<string, string[]>;
    let requirements: Map<string, Requirement[]>;

    beforeAll(() => {
      requirements = new Map(
        Object.entries(document.paths).flatMap(([path, methods]) =>
          Object.entries(methods as Record<string, { security?: Requirement[] }>).map(
            ([method, { security }]) => [`${method.toUpperCase()} ${path}`, security ?? [{}]] as const,
          ),
        ),
      );
    });

    function routesFor(accepts: (requirement: Requirement) => boolean): string[] {
      return [...requirements]
        .filter(([, alternatives]) => alternatives.some(accepts))
        .map(([route]) => route)
        .sort();
    }

    it('lists the routes that work without a token', () => {
      expect(routesFor((requirement) => Object.keys(requirement).length === 0)).toEqual([
        'GET /livez',
        'GET /readyz',
        'GET /v2/auth/nonce',
        'GET /v2/openapi.json',
        'GET /v2/payments/{id}',
        'GET /v2/registry',
        'GET /v2/transfers',
        'POST /v2/auth/session',
        'POST /v2/payments',
      ]);
    });

    it('lists the routes that take an API key, with the scope the key needs', () => {
      expect(routesFor(({ apiKey }) => apiKey?.join() === 'payments:read')).toEqual([
        'GET /v2/events',
        'GET /v2/events/{id}',
        'GET /v2/exports',
        'GET /v2/forwards',
        'GET /v2/payments',
        'GET /v2/payments/{id}',
      ]);
      expect(routesFor(({ apiKey }) => apiKey?.join() === 'payments:write')).toEqual([
        'POST /v2/payments',
        'POST /v2/payments/{id}/resolution',
      ]);
      expect(routesFor(({ apiKey }) => apiKey !== undefined)).toHaveLength(8);
    });

    it('takes a wallet sign-in everywhere else, and also where a key works', () => {
      const withoutSignIn = [...requirements]
        .filter(([, alternatives]) => !alternatives.some(({ session }) => session !== undefined))
        .map(([route]) => route)
        .sort();

      expect(withoutSignIn).toEqual([
        'GET /livez',
        'GET /readyz',
        'GET /v2/auth/nonce',
        'GET /v2/openapi.json',
        'GET /v2/registry',
        'GET /v2/transfers',
        'POST /v2/auth/session',
      ]);
    });

    it('lists the changes that only the owner can make, not staff', () => {
      expect(routesFor(({ session }) => session?.includes('owner') === true)).toEqual([
        'DELETE /v2/api-keys/{id}',
        'DELETE /v2/merchants/me/wallets/{id}',
        'DELETE /v2/webhook-endpoints/{id}',
        'PATCH /v2/merchant/settings',
        'PATCH /v2/webhook-endpoints/{id}',
        'POST /v2/api-keys',
        'POST /v2/auth/actions',
        'POST /v2/destinations',
        'POST /v2/destinations/{id}/retire',
        'POST /v2/events/{id}/resend',
        'POST /v2/merchants/me/onboarding',
        'POST /v2/merchants/me/wallets',
        'POST /v2/webhook-endpoints',
      ]);
    });

    it('describes both kinds of token', () => {
      expect(document.components?.securitySchemes).toMatchObject({
        apiKey: { type: 'http', scheme: 'bearer', description: expect.stringContaining('zk_test_') as unknown },
        session: { type: 'http', scheme: 'bearer', description: expect.stringContaining('sign-in') as unknown },
      });
    });
  });

  it('never calls a confirmed payment final, and says how long that takes on Base', () => {
    expect(sentencesIn(document).filter((text) => /\bfinal\b/i.test(text))).toEqual([
      expect.stringContaining('On Base, a confirmed transfer is final about 20 minutes later'),
    ]);
  });

  it('warns that metadata is not private', () => {
    expect(document.components?.schemas?.['RegisterPaymentRequestDto']).toMatchObject({
      properties: { metadata: { description: expect.stringContaining('Everyone who has the payment id can read') as unknown } },
    });
  });

  it('shows an example payment whose parts add up', () => {
    const schemas = document.components?.schemas as Record<string, { properties: Record<string, { example: string }> }>;
    const example = (schema: string, property: string): bigint => BigInt(schemas[schema]?.properties[property]?.example ?? '');
    const asked = example('RegisterPaymentRequestDto', 'amount');

    expect(example('ReceivedTotalsDto', 'confirmed')).toBe(asked);
    expect(example('PayerTransferDto', 'amount')).toBe(asked);
    expect(example('PayerSettlementDto', 'merchant_amount') + example('PayerSettlementDto', 'fee_amount')).toBe(asked);
  });

  it('calls the money that reaches a merchant a forward', () => {
    expect(sentencesIn(document).filter((text) => /payout|settlement|sweep/i.test(text))).toEqual([]);
  });
});
