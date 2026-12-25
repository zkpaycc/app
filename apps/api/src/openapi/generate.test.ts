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

  it('says whom to write to and which terms apply', () => {
    expect(document.info.contact).toEqual({
      name: 'zkpay',
      url: 'https://zkpay.cc/support',
      email: 'support@zkpay.cc',
    });
    expect(document.info.termsOfService).toBe('https://zkpay.cc/terms');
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

  it('says for each route what a caller needs', () => {
    const routes = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods as Record<string, { security?: Record<string, string[]>[] }>).map(
        ([method, { security = [{}] }]) => ({ route: `${method.toUpperCase()} ${path}`, access: JSON.stringify(security) }),
      ),
    );
    const byAccess = Object.groupBy(routes, ({ access }) => access);
    const routesWith = (...security: Record<string, string[]>[]): string[] | undefined =>
      byAccess[JSON.stringify(security)]?.map(({ route }) => route).sort();
    const nothing = {};
    const signIn = { session: [] };
    const owner = { session: ['owner'] };
    const key = (scope: string): Record<string, string[]> => ({ apiKey: [scope] });

    expect(routesWith(nothing)).toEqual([
      'GET /livez',
      'GET /readyz',
      'GET /v2/auth/nonce',
      'GET /v2/openapi.json',
      'GET /v2/registry',
      'GET /v2/transfers',
      'POST /v2/auth/session',
    ]);
    expect(routesWith(nothing, key('payments:read'), signIn)).toEqual(['GET /v2/payments/{id}']);
    expect(routesWith(nothing, key('payments:write'), signIn)).toEqual(['POST /v2/payments']);
    expect(routesWith(key('payments:read'), signIn)).toEqual([
      'GET /v2/events',
      'GET /v2/events/{id}',
      'GET /v2/exports',
      'GET /v2/forwards',
      'GET /v2/payments',
    ]);
    expect(routesWith(key('payments:write'), signIn)).toEqual(['POST /v2/payments/{id}/resolution']);
    expect(routesWith(signIn)).toEqual([
      'DELETE /v2/auth/session',
      'GET /v2/api-keys',
      'GET /v2/destinations',
      'GET /v2/destinations/changes',
      'GET /v2/merchant/settings',
      'GET /v2/merchants/me',
      'GET /v2/merchants/me/wallets',
      'GET /v2/wallet-invites/{id}',
      'GET /v2/webhook-endpoints',
      'POST /v2/merchants',
      'POST /v2/wallet-invites/{id}/accept',
      'POST /v2/webhook-endpoints/{id}/ping',
    ]);
    expect(routesWith(owner)).toEqual([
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
    expect(Object.keys(byAccess)).toHaveLength(7);
  });

  it('describes both kinds of token', () => {
    expect(document.components?.securitySchemes).toMatchObject({
      apiKey: { type: 'http', scheme: 'bearer', description: expect.stringContaining('zk_test_') as unknown },
      session: { type: 'http', scheme: 'bearer', description: expect.stringContaining('sign-in') as unknown },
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

  it('shows one example payment, from the amount asked for to the forward', () => {
    const schemas = document.components?.schemas as Record<string, { properties: Record<string, { example?: string }> }>;
    const example = (schema: string, property: string): string => schemas[schema]?.properties[property]?.example ?? '';
    const asked = example('RegisterPaymentRequestDto', 'amount');

    expect(example('PaymentResponseDto', 'amount')).toBe(asked);
    expect(example('ReceivedTotalsDto', 'confirmed')).toBe(asked);
    expect(example('PayerTransferDto', 'amount')).toBe(asked);
    expect(
      BigInt(example('PayerSettlementDto', 'merchant_amount')) + BigInt(example('PayerSettlementDto', 'fee_amount')),
    ).toBe(BigInt(asked));
    for (const schema of ['PayerTransferDto', 'PayerSettlementDto']) {
      expect(example(schema, 'network')).toBe(example('PaymentResponseDto', 'network'));
      expect(example(schema, 'asset')).toBe(example('PaymentResponseDto', 'asset'));
    }
    expect(example('PaymentResponseDto', 'status')).toBe('paid');
    expect(example('PaymentResponseDto', 'settlement_status')).toBe('forwarded');
  });

  it('calls the money that reaches a merchant a forward', () => {
    expect(sentencesIn(document).filter((text) => /payout|settlement|sweep/i.test(text))).toEqual([]);
  });
});
