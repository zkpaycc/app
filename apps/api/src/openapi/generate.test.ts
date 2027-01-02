import { readFileSync } from 'node:fs';
import type { OpenAPIObject } from '@nestjs/swagger';
import { isAddress } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from './generate.js';

interface Texts {
  readonly summary?: string;
  readonly description?: string;
}

interface Schema extends Texts {
  readonly $ref?: string;
  readonly items?: Schema;
  readonly anyOf?: readonly Schema[];
  readonly allOf?: readonly Schema[];
  readonly example?: unknown;
}

interface Parameter extends Texts {
  readonly name: string;
  readonly schema: Schema;
}

interface Operation extends Texts {
  readonly parameters?: readonly Parameter[];
  readonly security?: Record<string, string[]>[];
  readonly requestBody?: Content;
  readonly responses: Record<string, Content>;
}

interface Content {
  readonly content?: Record<string, { readonly schema?: object }>;
}

function leadsToSchema({ $ref, items, anyOf = [], allOf = [] }: Schema): boolean {
  const inner = items === undefined ? [] : [items];
  return $ref !== undefined || [...inner, ...anyOf, ...allOf].some(leadsToSchema);
}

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

  it('is the document in the repository, which the api serves', () => {
    const committed = readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8');

    expect(committed).toBe(`${JSON.stringify(document, null, 2)}\n`);
  });

  it('begins with payments and ends with the health checks', () => {
    const paths = Object.keys(document.paths);

    expect(paths.slice(0, 2)).toEqual(['/v2/payments', '/v2/payments/{id}']);
    expect(paths.slice(-2)).toEqual(['/livez', '/readyz']);
  });

  it('describes every event that an endpoint can get', () => {
    const { webhooks } = document as OpenAPIObject & { readonly webhooks: object };

    expect(Object.keys(webhooks)).toEqual([
      'destination.changed',
      'payment.confirmed',
      'payment.deferred',
      'payment.dropped',
      'payment.forwarded',
      'payment.overpaid',
      'payment.partial',
      'payment.seen',
      'payment.wrong_asset',
      'payment.wrong_network',
      'webhook.ping',
    ]);
  });

  it('names the values that a state can have, and leaves room for new ones', () => {
    const { properties } = document.components?.schemas?.['PaymentResponseDto'] as {
      readonly properties: Record<string, Record<string, unknown>>;
    };

    for (const [field, value] of [
      ['kind', 'per_customer'],
      ['status', 'paid_within_tolerance'],
      ['amount_status', 'partial'],
      ['settlement_status', 'forwarded'],
      ['exceptions', 'forward_failed'],
    ] as const) {
      const described = properties[field];
      expect(described?.['x-known-values'], field).toContain(value);
      expect(described?.['description'], field).toContain(`\`${value}\``);
      expect(described, field).not.toHaveProperty('enum');
    }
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
          'The only server. A `zk_test_` key works with testnets, a `zk_live_` key with mainnets.',
      },
    ]);
  });

  const listOperations = (): (Operation & { readonly route: string })[] =>
    Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods as Record<string, Operation>).map(([method, operation]) => ({
        route: `${method.toUpperCase()} ${path}`,
        ...operation,
      })),
    );

  const listEvents = (): (Operation & { readonly route: string })[] => {
    const { webhooks } = document as OpenAPIObject & {
      readonly webhooks: Record<string, Record<string, Operation>>;
    };
    return Object.entries(webhooks).flatMap(([route, methods]) =>
      Object.values(methods).map((operation) => ({ route, ...operation })),
    );
  };

  const listFields = (): (Schema & { readonly name: string })[] =>
    Object.entries(
      document.components?.schemas as Record<string, { properties?: Record<string, Schema> }>,
    ).flatMap(([schema, { properties = {} }]) =>
      Object.entries(properties).map(([name, field]) => ({ name: `${schema}.${name}`, ...field })),
    );

  it('gives every operation a title that fits in a menu, and every event one short sentence', () => {
    const ONE_CLAUSE = /^[A-Z][^.,:;]*$/;

    for (const { route, summary } of listOperations()) {
      expect(summary, route).toMatch(ONE_CLAUSE);
      expect(summary?.length, route).toBeLessThanOrEqual(40);
    }
    for (const { route, summary } of listEvents()) {
      expect(summary, route).toMatch(/^[^.]+$/);
      expect(summary?.length, route).toBeLessThanOrEqual(60);
    }
  });

  it('explains every operation, parameter and group in whole sentences', () => {
    for (const { route, description, parameters = [] } of [...listOperations(), ...listEvents()]) {
      expect(description, route).toMatch(/\.$/);
      for (const parameter of parameters) {
        expect(parameter.description, `${route} ${parameter.name}`).toMatch(/\.$/);
      }
    }
    for (const { name, description } of document.tags ?? []) {
      expect(description, name).toMatch(/\.$/);
    }
  });

  it('explains every field that does not lead to a schema of its own', () => {
    for (const { name, $ref, description } of listFields()) {
      if ($ref === undefined) expect(description, name).toMatch(/\.$/);
    }
  });

  it('shows an example of every parameter and of every field that does not lead to a schema', () => {
    for (const { route, parameters = [] } of listOperations()) {
      for (const { name, schema } of parameters) {
        expect(schema, `${route} ${name}`).toHaveProperty('example');
      }
    }
    for (const { name, ...field } of listFields()) {
      if (!leadsToSchema(field)) expect(field, name).toHaveProperty('example');
    }
  });

  it('shows no address with a wrong checksum, and no key that could work', () => {
    const text = JSON.stringify(document);
    const addresses = text.match(/\b0x[0-9a-fA-F]{40}\b/g) ?? [];

    expect(addresses).not.toHaveLength(0);
    expect(addresses.filter((address) => !isAddress(address))).toEqual([]);
    expect(text).not.toMatch(/zk_(?:live|test)_\w{8}_\w/);
  });

  const hasSchema = ({ content = {} }: Content): boolean => {
    const types = Object.values(content);
    return types.length > 0 && types.every(({ schema }) => Object.keys(schema ?? {}).length > 0);
  };

  it('describes the body of every request that has one', () => {
    const withoutBody = listOperations().filter(
      ({ route, requestBody }) => /^(POST|PATCH|PUT) /.test(route) && !hasSchema(requestBody ?? {}),
    );

    expect(withoutBody.map(({ route }) => route)).toEqual(['POST /v2/webhook-endpoints/{id}/ping']);
  });

  it('describes every answer that has a body, errors included', () => {
    const isComplete = ({ responses }: Operation): boolean =>
      Object.keys(responses).some((status) => status.startsWith('2')) &&
      Object.entries(responses).every(
        ([status, answer]) => ['204', '304'].includes(status) || hasSchema(answer),
      );
    const undescribed = listOperations().filter((operation) => !isComplete(operation));

    expect(undescribed.map(({ route }) => route)).toEqual([]);
    for (const { route, responses } of listOperations()) {
      expect(JSON.stringify(responses['default']), route).toContain('ApiErrorEnvelopeDto');
    }
    for (const { route, responses, parameters = [] } of listEvents()) {
      expect(responses, route).not.toHaveProperty('default');
      const headerNames = parameters
        .filter((param) => (param as { readonly in?: string }).in === 'header')
        .map((param) => param.name)
        .sort();
      expect(headerNames, route).toEqual([
        'user-agent',
        'webhook-id',
        'webhook-signature',
        'webhook-timestamp',
      ]);
    }
  });

  it('says for each route what a caller needs', () => {
    const byAccess = Object.groupBy(listOperations(), ({ security = [{}] }) =>
      JSON.stringify(security),
    );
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
      'GET /v2/payments',
    ]);
    expect(routesWith(key('payments:write'), signIn)).toEqual(['POST /v2/payments/{id}/resolution']);
    expect(routesWith(signIn)).toEqual([
      'DELETE /v2/auth/session',
      'GET /v2/api-keys',
      'GET /v2/destinations',
      'GET /v2/destinations/changes',
      'GET /v2/merchants/me',
      'GET /v2/merchants/me/settings',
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
      'PATCH /v2/merchants/me',
      'PATCH /v2/merchants/me/settings',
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
      expect.stringContaining('become final after L1 finality'),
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
    const withoutCode = sentencesIn(document).map((text) => text.replace(/`[^`]*`/g, ''));

    expect(withoutCode.filter((text) => /payout|settlement|sweep/i.test(text))).toEqual([]);
  });
});
