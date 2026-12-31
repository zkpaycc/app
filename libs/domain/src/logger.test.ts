import { beforeEach, describe, expect, it } from 'vitest';
import {
  REDACTED_VALUE,
  createLogger,
  redactLogString,
  redactLogValue,
  type StructuredLogger,
} from './index.js';

describe('createLogger', () => {
  let lines: string[];
  let logger: StructuredLogger;

  const readEntries = (): unknown[] => lines.map((line) => JSON.parse(line) as unknown);

  beforeEach(() => {
    lines = [];
    logger = createLogger('api', {
      sink: (line) => lines.push(line),
      nowFn: () => new Date('2026-12-22T00:00:00Z'),
    });
  });

  it('writes the time, the severity, the service and the fields in one line', () => {
    logger.warn('request_processed', { request_id: 'req_1', amount: 5n });

    expect(readEntries()).toEqual([
      {
        timestamp: '2026-12-22T00:00:00.000Z',
        severity: 'WARNING',
        level: 'warn',
        service: 'api',
        message: 'request_processed',
        request_id: 'req_1',
        amount: '5',
      },
    ]);
  });

  it('leaves out what matters less than its level', () => {
    const quiet = createLogger('api', { sink: (line) => lines.push(line), minLevel: 'error' });

    quiet.warn('request_refused');
    quiet.error('request_failed');

    expect(readEntries()).toMatchObject([{ message: 'request_failed' }]);
  });

  it('adds the fields of a child to its lines', () => {
    logger.child({ network: 'eip155:1' }).info('block_read', { height: 7 });

    expect(readEntries()).toMatchObject([{ service: 'api', network: 'eip155:1', height: 7 }]);
  });

  it('hides a secret in the message itself', () => {
    logger.error('No answer to Bearer hidden123456');

    expect(readEntries()).toMatchObject([{ message: `No answer to Bearer ${REDACTED_VALUE}` }]);
  });

  it.each([
    'Authorization',
    'cookie',
    'x-api-key',
    'apiKey',
    'x-token',
    'webhook_url',
    'webhook_body',
    'webhook-signature',
    'action_signature',
    'redirect_url',
    'metadata',
    'private_key',
    'mnemonic',
    'passphrase',
    'seed',
    'passwd',
    'database_password',
    'secret',
    'jwt_secret',
    'realtime_push_secret',
    'bearer',
    'access_token',
    'refresh_token',
    'jwt_token',
  ])('hides what %s holds, and leaves the object of the caller alone', (field) => {
    const fields = { requests: [{ [field]: 'hidden', network: 'eip155:1' }] };

    logger.info('request_processed', fields);

    expect(readEntries()).toMatchObject([
      { requests: [{ [field]: REDACTED_VALUE, network: 'eip155:1' }] },
    ]);
    expect(fields.requests[0]).toHaveProperty(field, 'hidden');
  });
});

describe('redactLogString', () => {
  it.each([
    ['a database password', 'postgresql://zkpay:hidden@db:5432/zkpay', `postgresql://${REDACTED_VALUE}@db:5432/zkpay`],
    ['the same in the short form', 'postgres://zkpay:hidden@db/zkpay', `postgres://${REDACTED_VALUE}@db/zkpay`],
    ['a Valkey password', 'rediss://default:hidden@cache:6379', `rediss://${REDACTED_VALUE}@cache:6379`],
    ['a bearer token', 'sent Bearer hidden123456', `sent Bearer ${REDACTED_VALUE}`],
    ['a test API key', 'got zk_test_hidden987654', `got ${REDACTED_VALUE}`],
    ['a live API key', 'got zk_live_hidden987654', `got ${REDACTED_VALUE}`],
    ['a named secret', 'with api_key=hidden', `with api_key=${REDACTED_VALUE}`],
  ])('hides %s inside a text', (_case, text, redacted) => {
    expect(redactLogString(text)).toBe(redacted);
  });
});

describe('redactLogValue', () => {
  it.each([
    ['a date', new Date('2026-12-22T00:00:00Z'), '2026-12-22T00:00:00.000Z'],
    ['a date that does not exist', new Date('2026-13-45'), 'Invalid Date'],
    ['bytes', new Uint8Array(32), 'bytes(32)'],
    ['a symbol', Symbol('paid'), 'Symbol(paid)'],
    ['a function', () => 'paid', '[UNSERIALIZABLE]'],
  ])('writes %s as text', (_case, value, text) => {
    expect(redactLogValue({ value })).toEqual({ value: text });
  });

  it('ends where an object contains itself', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(redactLogValue(circular)).toEqual({ self: '[CIRCULAR]' });
  });

  it('ends where an error is its own cause', () => {
    const error = new Error('No answer');
    error.cause = error;

    expect(redactLogValue(error)).toMatchObject({ message: 'No answer', cause: '[CIRCULAR]' });
  });

  it('writes an object in every place that holds it', () => {
    const amount = { units: 5n };

    expect(redactLogValue({ before: amount, after: amount, each: [amount, amount] })).toEqual({
      before: { units: '5' },
      after: { units: '5' },
      each: [{ units: '5' }, { units: '5' }],
    });
  });

  it('ends ten levels down', () => {
    const nest = (levels: number): unknown => (levels === 0 ? {} : [nest(levels - 1)]);

    expect(JSON.stringify(redactLogValue(nest(9)))).toBe('[[[[[[[[[{}]]]]]]]]]');
    expect(JSON.stringify(redactLogValue(nest(10)))).toBe('[[[[[[[[[["[MAX_DEPTH]"]]]]]]]]]]');
  });

  it('says why an error happened', () => {
    const refusal = Object.assign(new Error('No key for Bearer hidden123456'), { code: 'no_key' });

    expect(redactLogValue(new Error('Could not sign', { cause: refusal }))).toEqual({
      name: 'Error',
      message: 'Could not sign',
      cause: { name: 'Error', message: `No key for Bearer ${REDACTED_VALUE}`, code: 'no_key' },
    });
  });

  it('says why each of several attempts failed', () => {
    const failures = ['::1', '127.0.0.1'].map((host) => new Error(`connect ECONNREFUSED ${host}`));

    expect(redactLogValue(new AggregateError(failures))).toEqual({
      name: 'AggregateError',
      message: '',
      errors: [
        { name: 'Error', message: 'connect ECONNREFUSED ::1' },
        { name: 'Error', message: 'connect ECONNREFUSED 127.0.0.1' },
      ],
    });
  });
});
