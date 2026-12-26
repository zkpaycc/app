import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { WebhookVerificationError, verifyWebhook } from '@zkpay/sdk/webhooks';
import { keccak256, toHex, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalDevKeyBackend, SigningService } from './index.js';

interface WebhookVectorCase {
  readonly name: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signers: readonly string[];
  readonly nowSeconds: number;
  readonly expectedPaymentId: string;
  readonly pinnedDestinations: Readonly<Record<string, readonly string[]>>;
  readonly expect:
    | { readonly valid: true; readonly signer: string }
    | { readonly valid: false; readonly code: string };
}

const KEYS: Readonly<Record<string, Hex>> = {
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266':
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8':
    '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
};
const VECTORS = new URL('../../../spec-vectors/webhooks/', import.meta.url);
const file = readFileSync(new URL('conformance.json', VECTORS));
const { cases } = JSON.parse(file.toString()) as { readonly cases: readonly WebhookVectorCase[] };

describe('the webhook vectors of the spec', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('are the ones that the spec published', () => {
    const [checksum] = readFileSync(new URL('SHA256SUMS', VECTORS), 'utf8').split(/\s+/);

    expect(createHash('sha256').update(file).digest('hex')).toBe(checksum);
  });

  it.each(cases.filter((vector) => vector.expect.valid))(
    'hold the signatures that we give: $name',
    async ({ rawBody, headers, nowSeconds }) => {
      vi.useFakeTimers({ toFake: ['Date'], now: nowSeconds * 1_000 });
      const { 'webhook-id': id = '', 'webhook-signature': header = '' } = headers;
      const service = new SigningService({
        backend: new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: KEYS }),
        registry: createRegistryClient(getSnapshot()),
        webhookKeyIds: Object.keys(KEYS).filter((address) => header.includes(address)),
      });

      const entries = await service.signWebhook({
        id,
        timestamp: BigInt(headers['webhook-timestamp'] ?? 0),
        bodyHash: keccak256(toHex(rawBody)),
      });

      expect(header).toContain(SigningService.formatWebhookSignatureHeader(entries));
    },
  );

  it.each(cases)('get the verdict of the spec from the SDK: $name', async (vector) => {
    const { rawBody, headers, signers, nowSeconds, expectedPaymentId, pinnedDestinations } = vector;
    const verified = verifyWebhook(rawBody, headers, {
      signers,
      nowSeconds,
      isMyPayment: (id: string) => id === expectedPaymentId,
      pinnedDestinations: Object.fromEntries(
        Object.entries(pinnedDestinations).map(([family, destinations]) => [
          family,
          destinations.map((destination) => Buffer.from(destination, 'hex')),
        ]),
      ),
    });

    if (vector.expect.valid) {
      await expect(verified).resolves.toMatchObject({ signer: vector.expect.signer });
    } else {
      await expect(verified).rejects.toMatchObject({
        name: WebhookVerificationError.name,
        code: vector.expect.code,
      });
    }
  });
});
