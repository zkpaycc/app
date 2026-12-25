import { describe, expect, it } from 'vitest';
import { checkOpenApiCompat } from './compat.js';

const BEFORE = {
  paths: { '/v2/payments': { get: {}, post: {} }, '/v2/registry': { get: {} } },
  webhooks: { 'payment.confirmed': { post: {} }, 'webhook.ping': { post: {} } },
  components: {
    schemas: {
      Payment: {
        properties: {
          id: { type: 'string' },
          status: { type: 'string', 'x-known-values': ['paid', 'waiting'] },
        },
      },
      Wallet: { properties: { id: { type: 'string' } } },
    },
  },
};

type Document = typeof BEFORE;

describe('checkOpenApiCompat', () => {
  const pathsOfViolations = (change: (after: Document) => unknown): string[] => {
    const after = structuredClone(BEFORE);
    change(after);
    return checkOpenApiCompat(BEFORE, after).map(({ path }) => path);
  };
  const { Payment } = BEFORE.components.schemas;
  const paymentWith = (properties: Record<string, unknown>) => (after: Document) =>
    Object.assign(after.components.schemas.Payment, {
      properties: { ...Payment.properties, ...properties },
    });

  it.each<[string, (after: Document) => unknown]>([
    ['nothing new', () => undefined],
    ['a new path', (after) => Object.assign(after.paths, { '/v2/exports': { get: {} } })],
    ['a new field', paymentWith({ ref: { type: 'string' } })],
    [
      'a new value',
      paymentWith({ status: { type: 'string', 'x-known-values': ['held', 'paid', 'waiting'] } }),
    ],
  ])('takes a document with %s', (_name, change) => {
    expect(pathsOfViolations(change)).toEqual([]);
  });

  it.each<[string, string, (after: Document) => unknown]>([
    [
      'a path',
      'paths./v2/registry',
      (after) => Reflect.deleteProperty(after.paths, '/v2/registry'),
    ],
    [
      'a method',
      'paths./v2/payments.post',
      (after) => Reflect.deleteProperty(after.paths['/v2/payments'], 'post'),
    ],
    [
      'a webhook',
      'webhooks.webhook.ping',
      (after) => Reflect.deleteProperty(after.webhooks, 'webhook.ping'),
    ],
    [
      'a schema',
      'components.schemas.Wallet',
      (after) => Reflect.deleteProperty(after.components.schemas, 'Wallet'),
    ],
    [
      'a field',
      'components.schemas.Payment.properties.id',
      (after) => Reflect.deleteProperty(after.components.schemas.Payment.properties, 'id'),
    ],
    [
      'the type of a field',
      'components.schemas.Payment.properties.id',
      paymentWith({ id: { type: ['string', 'null'] } }),
    ],
    [
      'a known value',
      'components.schemas.Payment.properties.status.x-known-values',
      paymentWith({ status: { type: 'string', 'x-known-values': ['paid'] } }),
    ],
  ])('says that clients would miss %s', (_name, path, change) => {
    expect(pathsOfViolations(change)).toEqual([path]);
  });
});
