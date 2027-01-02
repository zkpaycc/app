import { describe, expect, it } from 'vitest';
import { checkOpenApiCompat } from './compat.js';

const BEFORE = {
  paths: {
    '/v2/payments': {
      get: {
        parameters: [{ name: 'limit', in: 'query', required: false }],
        responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Payment' } } } }, '400': {} },
      },
      post: {
        requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/CreatePayment' } } } },
        responses: { '201': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Payment' } } } } },
      },
    },
    '/v2/registry': { get: { responses: { '200': {} } } },
  },
  webhooks: { 'payment.confirmed': { post: {} }, 'webhook.ping': { post: {} } },
  components: {
    schemas: {
      CreatePayment: {
        required: ['network'],
        properties: {
          network: { type: 'string' },
          mode: { type: 'string', enum: ['fast', 'safe'] },
        },
      },
      Payment: {
        required: ['id', 'status'],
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
  const { Payment, CreatePayment } = BEFORE.components.schemas;
  const paymentWith = (properties: Record<string, unknown>) => (after: Document) =>
    Object.assign(after.components.schemas.Payment, {
      properties: { ...Payment.properties, ...properties },
    });
  const createWith = (patch: Record<string, unknown>) => (after: Document) =>
    Object.assign(after.components.schemas.CreatePayment, {
      ...CreatePayment,
      ...patch,
    });

  it.each<[string, (after: Document) => unknown]>([
    ['nothing new', () => undefined],
    ['a new path', (after) => Object.assign(after.paths, { '/v2/exports': { get: {} } })],
    ['a new field', paymentWith({ ref: { type: 'string' } })],
    [
      'a new value',
      paymentWith({ status: { type: 'string', 'x-known-values': ['held', 'paid', 'waiting'] } }),
    ],
    [
      'a new enum value',
      createWith({ properties: { ...CreatePayment.properties, mode: { type: 'string', enum: ['fast', 'safe', 'instant'] } } }),
    ],
  ])('takes a document with %s', (_name, change) => {
    expect(pathsOfViolations(change)).toEqual([]);
  });

  it.each<[string, string[], (after: Document) => unknown]>([
    [
      'a path',
      ['paths./v2/registry'],
      (after) => Reflect.deleteProperty(after.paths, '/v2/registry'),
    ],
    [
      'a method',
      ['paths./v2/payments.post'],
      (after) => Reflect.deleteProperty(after.paths['/v2/payments'], 'post'),
    ],
    [
      'a webhook',
      ['webhooks.webhook.ping'],
      (after) => Reflect.deleteProperty(after.webhooks, 'webhook.ping'),
    ],
    [
      'a schema',
      ['components.schemas.Wallet'],
      (after) => Reflect.deleteProperty(after.components.schemas, 'Wallet'),
    ],
    [
      'a field',
      ['components.schemas.Payment.properties.id'],
      (after) => Reflect.deleteProperty(after.components.schemas.Payment.properties, 'id'),
    ],
    [
      'the type of a response field becoming nullable',
      [
        'components.schemas.Payment.properties.id',
        'components.schemas.Payment.properties.id',
      ],
      paymentWith({ id: { type: ['string', 'null'] } }),
    ],
    [
      'a known value',
      ['components.schemas.Payment.properties.status.x-known-values'],
      paymentWith({ status: { type: 'string', 'x-known-values': ['paid'] } }),
    ],
    [
      'a removed parameter',
      ['paths./v2/payments.get.parameters.query:limit'],
      (after) => {
        after.paths['/v2/payments'].get.parameters = [];
      },
    ],
    [
      'a parameter becoming required',
      ['paths./v2/payments.get.parameters.query:limit'],
      (after) => {
        const param = after.paths['/v2/payments'].get.parameters[0];
        if (param !== undefined) param.required = true;
      },
    ],
    [
      'a removed response status code',
      ['paths./v2/payments.get.responses.400'],
      (after) => Reflect.deleteProperty(after.paths['/v2/payments'].get.responses, '400'),
    ],
    [
      'a removed closed enum value',
      ['components.schemas.CreatePayment.properties.mode.enum'],
      createWith({ properties: { ...CreatePayment.properties, mode: { type: 'string', enum: ['fast'] } } }),
    ],
    [
      'a newly required request property',
      ['components.schemas.CreatePayment.required.mode'],
      createWith({ required: ['network', 'mode'] }),
    ],
    [
      'a required response property becoming optional',
      ['components.schemas.Payment.required.status'],
      (after) => {
        after.components.schemas.Payment.required = ['id'];
      },
    ],
  ])('flags %s', (_name, expected, change) => {
    expect(pathsOfViolations(change)).toEqual(expected);
  });
});
