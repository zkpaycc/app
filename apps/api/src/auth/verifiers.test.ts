import { describe, expect, it } from 'vitest';
import { buildActionSigningText } from './verifiers.js';

const WALLET = '0x1111111111111111111111111111111111111111';

describe('buildActionSigningText', () => {
  it.each([
    ['destination.set', { family: 'eip155', destination: WALLET }, 'zkpay: add a destination'],
    [
      'destination.set',
      { family: 'eip155', destination: WALLET, replaces: `0x${'2'.repeat(40)}` },
      'zkpay: change your destination',
    ],
    ['destination.retire', { destination_id: 'dst_1' }, 'zkpay: retire a destination'],
    [
      'onboarding.setup',
      { destinations: [{ family: 'eip155', destination: WALLET }] },
      'zkpay: set your destinations',
    ],
  ])('opens a %s signature with what the owner is about to do', (action, params, title) => {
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
