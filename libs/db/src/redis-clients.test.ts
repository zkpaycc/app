import { describe, expect, it } from 'vitest';
import { readRedisOptions } from './redis-clients.js';

const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nMIIBFAKE\n-----END CERTIFICATE-----';

describe('readRedisOptions', () => {
  it('takes the server, the login and the database from the URL', () => {
    expect(readRedisOptions('redis://default:p%40ss@10.10.0.5:6380/2')).toEqual({
      host: '10.10.0.5',
      port: 6380,
      username: 'default',
      password: 'p@ss',
      db: 2,
    });
  });

  it('takes an IPv6 address without the brackets that a URL puts around it', () => {
    expect(readRedisOptions('redis://[::1]:6379')).toEqual({ host: '::1', port: 6379 });
  });

  it('uses the port of Redis when the URL names none', () => {
    expect(readRedisOptions('redis://10.10.0.5')).toEqual({ host: '10.10.0.5', port: 6379 });
  });

  it('checks the server against the public authorities when no certificate is given', () => {
    expect(readRedisOptions('rediss://10.10.0.5:6379')).toMatchObject({ tls: {} });
  });

  it.each([
    ['as it is', CERTIFICATE],
    ['with escaped line breaks', CERTIFICATE.replaceAll('\n', String.raw`\n`)],
    ['in base64', Buffer.from(CERTIFICATE).toString('base64')],
  ])('checks the server against a certificate given %s', (_form, certificate) => {
    expect(readRedisOptions('rediss://10.10.0.5:6379', certificate)).toMatchObject({
      tls: { ca: CERTIFICATE, rejectUnauthorized: true },
    });
  });
});
