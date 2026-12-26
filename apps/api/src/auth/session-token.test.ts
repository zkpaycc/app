import { parseApiConfig } from '@app/domain';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { readSessionToken, signSessionToken } from './session-token.js';

const HOUR_SECONDS = 3_600;
const SESSION = { sub: 'eip155:8453:0xabc', aud: 'https://app.zkpay.cc', wlt: 'eoa' } as const;

const configWith = (change: Readonly<Record<string, string>> = {}) =>
  parseApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://localhost/none',
    REDIS_URL: 'redis://localhost',
    JWT_SECRET: 'a-secret-of-at-least-32-characters-for-tests',
    IP_HASH_PEPPER: 'b'.repeat(64),
    JWT_TTL_SECONDS: String(HOUR_SECONDS),
    ...change,
  });

const secondsLeft = (expiresAt: Date): number => (expiresAt.getTime() - Date.now()) / 1_000;

describe('a session token', () => {
  const config = configWith();

  it('gives back what it was made for', () => {
    const { token } = signSessionToken(SESSION, undefined, config);

    expect(readSessionToken(token, config)).toMatchObject(SESSION);
  });

  it('lasts as long as we allow', () => {
    const { expiresAt } = signSessionToken(SESSION, undefined, config);

    expect(secondsLeft(expiresAt)).toBeCloseTo(HOUR_SECONDS, -1);
  });

  it('ends earlier when the wallet asked for that', () => {
    const inTenMinutes = new Date(Date.now() + 600_000);

    const { expiresAt } = signSessionToken(SESSION, inTenMinutes, config);

    expect(secondsLeft(expiresAt)).toBeCloseTo(600, -1);
  });

  it('never lasts longer because the wallet asked for that', () => {
    const inTwoHours = new Date(Date.now() + 2 * HOUR_SECONDS * 1_000);

    const { expiresAt } = signSessionToken(SESSION, inTwoHours, config);

    expect(secondsLeft(expiresAt)).toBeCloseTo(HOUR_SECONDS, -1);
  });

  it.each([
    ['was signed with another secret', { JWT_SECRET: 'another-secret-of-at-least-32-characters' }],
    ['came from another issuer', { JWT_ISSUER: 'https://api.example' }],
  ])('is refused when it %s', (_case, change) => {
    const { token } = signSessionToken(SESSION, undefined, configWith(change));

    expect(readSessionToken(token, config)).toBeNull();
  });

  it.each([
    ['has expired', { exp: Math.floor(Date.now() / 1_000) - 60 }],
    ['is of an older version', { ver: 1 }],
    ['does not say what kind of wallet it is for', { wlt: undefined }],
  ])('is refused when it %s', (_case, change) => {
    const claims = {
      ...SESSION,
      ver: 2,
      iss: config.JWT_ISSUER,
      jti: 'id',
      exp: Math.floor(Date.now() / 1_000) + HOUR_SECONDS,
    };
    const token = jwt.sign(
      JSON.parse(JSON.stringify({ ...claims, ...change })) as object,
      config.JWT_SECRET,
    );

    expect(readSessionToken(token, config)).toBeNull();
  });
});
