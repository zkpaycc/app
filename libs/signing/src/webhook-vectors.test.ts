import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { WebhookVerificationError, verifyWebhook } from '@zkpay/sdk/webhooks';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const VECTORS_DIR = path.join(APP_ROOT, 'spec-vectors', 'webhooks');

const ANVIL_0_PRIV: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_1_PRIV: Hex =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe('WH-06 spec webhook conformance vectors in @app/signing', () => {
  it('verifies SHA256SUMS integrity and matches @app/signing + @zkpay/sdk/webhooks across all 13 cases', async () => {
    const sums = fs.readFileSync(path.join(VECTORS_DIR, 'SHA256SUMS'), 'utf8').trim();
    const [expectedHash, relFile] = sums.split(/\s+/);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(relFile).toBe('conformance.json');

    const rawFile = fs.readFileSync(path.join(VECTORS_DIR, 'conformance.json'));
    const actualHash = crypto.createHash('sha256').update(rawFile).digest('hex');
    expect(actualHash).toBe(expectedHash);

    const doc = JSON.parse(rawFile.toString('utf8')) as {
      readonly fileVersion: number;
      readonly cases: readonly WebhookVectorCase[];
    };
    expect(doc.fileVersion).toBe(1);
    expect(doc.cases.length).toBeGreaterThanOrEqual(13);

    const backend = new LocalDevKeyBackend({
      nodeEnv: 'test',
      secp256k1Keys: { k0: ANVIL_0_PRIV, k1: ANVIL_1_PRIV },
    });

    for (const c of doc.cases) {
      const pinned: Record<string, Uint8Array[]> = {};
      for (const [family, hexList] of Object.entries(c.pinnedDestinations)) {
        pinned[family] = hexList.map(hexToBytes);
      }
      const opts = {
        signers: c.signers,
        nowSeconds: c.nowSeconds,
        isMyPayment: (id: string) => id === c.expectedPaymentId,
        pinnedDestinations: pinned,
      };
      if (c.expect.valid) {
        const verified = await verifyWebhook(c.rawBody, c.headers, opts);
        expect(verified.signer, c.name).toBe(c.expect.signer);

        const bodyHash: Hex =
          `0x${Buffer.from(keccak_256(new TextEncoder().encode(c.rawBody))).toString('hex')}`;
        const ts = Number(c.headers['webhook-timestamp']);
        const keyIds = c.name === 'valid-two-keys-rotation' ? ['k0', 'k1'] : ['k0'];
        const svc = new SigningService({
          backend,
          registry: createRegistryClient(getSnapshot()),
          webhookKeyIds: keyIds,
          nowSecondsFn: () => ts,
        });
        const signed = await svc.signWebhook({
          id: c.headers['webhook-id'] ?? '',
          timestamp: BigInt(ts),
          bodyHash,
        });
        const formatted = signed.map((e) => `eip712v1,${e.signer},${e.signature}`).join(' ');
        expect(c.headers['webhook-signature'], c.name).toContain(formatted);
      } else {
        await expect(verifyWebhook(c.rawBody, c.headers, opts), c.name).rejects.toMatchObject({
          name: WebhookVerificationError.name,
          code: c.expect.code,
        });
      }
    }
  });
});
