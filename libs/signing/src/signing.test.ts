import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  LocalDevKeyBackend,
  SigningService,
  decodeDerSecp256k1,
  validateEvacuateRequest,
  type WebhookSignFields,
} from './index.js';

// Account 0 of Anvil, which signs the example in docs/05-backend/webhooks.md.
const KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDRESS: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const NOW = 1_767_176_551;

describe('signing a webhook', () => {
  const service = new SigningService({
    backend: new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: { webhook: KEY } }),
    registry: createRegistryClient(getSnapshot()),
    webhookKeyIds: ['webhook'],
    nowSecondsFn: () => NOW,
  });
  const fields: WebhookSignFields = {
    id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
    timestamp: BigInt(NOW),
    bodyHash: '0xd8e041a018d84df241c382f83d958b02cadc5695c824b65f4af37ec22a23a08c',
  };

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

describe('LocalDevKeyBackend', () => {
  it('refuses to run in production', () => {
    expect(
      () => new LocalDevKeyBackend({ nodeEnv: 'production', secp256k1Keys: { webhook: KEY } }),
    ).toThrow(/forbidden/);
  });
});

describe('decodeDerSecp256k1', () => {
  it('turns a high s into the low one', () => {
    const r = [0x02, 1, 0x01];
    const highS = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140';
    const s = [0x02, 33, 0x00, ...Buffer.from(highS, 'hex')];

    const signature = Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);

    expect(decodeDerSecp256k1(signature)).toMatchObject({ r: 1n, s: 1n });
  });
});

describe('validateEvacuateRequest', () => {
  const evacuate = { to: ADDRESS, data: new Uint8Array(), evacuateTo: ADDRESS };

  it('lets a plain transfer to the configured wallet through', () => {
    expect(() => {
      validateEvacuateRequest(evacuate);
    }).not.toThrow();
  });

  it.each([
    ['while no wallet is configured', { evacuateTo: undefined }, 'evacuate_disabled'],
    ['to another wallet', { to: `0x${'1'.repeat(40)}` }, 'evacuate_target_mismatch'],
    ['that carries data', { data: Uint8Array.of(1) }, 'evacuate_nonempty_data'],
  ])('refuses a transfer %s', (_, change, code) => {
    expect(() => {
      validateEvacuateRequest({ ...evacuate, ...change });
    }).toThrow(expect.objectContaining({ code }));
  });
});
