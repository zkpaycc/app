import { describe, expect, it } from 'vitest';
import { assertLocalDatabase } from './local-database.js';

describe('assertLocalDatabase', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', 'postgres'])('takes a database at %s', (host) => {
    expect(() => {
      assertLocalDatabase(`postgresql://zkpay@${host}:5432/zkpay`);
    }).not.toThrow();
  });

  it.each([
    ['on another machine', 'postgresql://zkpay@prod.db.example.com/zkpay'],
    ['that the query names', 'postgresql://zkpay@localhost/zkpay?host=prod.db.example.com'],
  ])('refuses a database %s', (_, url) => {
    expect(() => {
      assertLocalDatabase(url);
    }).toThrow('not for prod.db.example.com');
  });

  it('does not repeat an address that it cannot read, because it holds a password', () => {
    expect(() => {
      assertLocalDatabase('postgresql://zkpay:hunter2@[localhost/zkpay');
    }).toThrow(/^DATABASE_URL is not a URL$/);
  });
});
