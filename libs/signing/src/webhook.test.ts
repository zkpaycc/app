import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import type { Address, Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalDevKeyBackend, SigningService, type WebhookSignFields } from './index.js';

// Account 0 of Anvil, which signs the example in docs/05-backend/webhooks.md.
const KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDRESS: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const NOW = 1_767_176_551;

describe('signing a webhook', () => {
  const service = new SigningService({
    backend: new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: { webhook: KEY } }),
    registry: createRegistryClient(getSnapshot()),
    webhookKeyIds: ['webhook'],
  });
  const fields: WebhookSignFields = {
    id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
    timestamp: BigInt(NOW),
    bodyHash: '0xd8e041a018d84df241c382f83d958b02cadc5695c824b65f4af37ec22a23a08c',
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1_000 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives the signature of the example in the docs', async () => {
    const signature =
      '0x3f41d4a0996897e0acb16c52c23a39492b884876ecf27f45150d941fbfbb9fa27518dcc152d630dd696a995f1cbd9d2e832e3c84502489d005ee541c8514da361b';

    const entries = await service.signWebhook(fields);

    expect(entries).toEqual([{ signer: ADDRESS, signature }]);
    expect(SigningService.formatWebhookSignatureHeader(entries)).toBe(
      `eip712v1,${ADDRESS},${signature}`,
    );
  });

  it.each<[string, Partial<WebhookSignFields>, string]>([
    ['an event id of another form', { id: 'not_an_event_id' }, 'invalid_event_id'],
    ['a body hash of another form', { bodyHash: '0x1234' }, 'invalid_body_hash'],
    [
      'a timestamp more than a minute ahead',
      { timestamp: BigInt(NOW + 61) },
      'webhook_timestamp_skew',
    ],
    [
      'a timestamp more than a minute old',
      { timestamp: BigInt(NOW - 61) },
      'webhook_timestamp_skew',
    ],
  ])('refuses %s', async (_, change, code) => {
    await expect(service.signWebhook({ ...fields, ...change })).rejects.toMatchObject({ code });
  });
});
