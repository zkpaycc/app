import { describe, expect, it } from 'vitest';
import { buildActionSigningText } from './verifiers.js';

describe('buildActionSigningText', () => {
  it.each([
    ['destination.set', { replaces: null }, 'zkpay: add a destination'],
    ['destination.set', { replaces: `0x${'1'.repeat(40)}` }, 'zkpay: change your destination'],
    ['destination.retire', {}, 'zkpay: retire a destination'],
    ['onboarding.setup', {}, 'zkpay: add your destinations'],
  ])('titles %s with %j as "%s"', (action, params, title) => {
    const text = buildActionSigningText({
      action,
      params,
      merchantId: 'mer_1',
      merchantDisplayName: 'Shop',
      origin: 'https://app.zkpay.cc',
      nonce: 'nonce',
      issuedAt: new Date(0),
    });

    expect(text.split('\n')[0]).toBe(title);
  });
});
