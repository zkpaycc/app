import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import type { KeyManagementServiceClient } from '@google-cloud/kms';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes, numberToBytes, numberToHex, toHex, type Address, type Hex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudKmsKeyBackend, LocalDevKeyBackend } from './index.js';

const KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADDRESS: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ORDER = secp256k1.Point.Fn.ORDER;

interface SignRequest {
  readonly name: string;
  readonly digest?: { readonly sha256: Uint8Array };
  readonly data?: Uint8Array;
}

function pemOf(secp256k1Key: Hex): string {
  const point = Buffer.from(secp256k1.getPublicKey(hexToBytes(secp256k1Key), false));
  const key = {
    kty: 'EC',
    crv: 'secp256k1',
    x: point.toString('base64url', 1, 33),
    y: point.toString('base64url', 33),
  };
  return createPublicKey({ format: 'jwk', key }).export({ type: 'spki', format: 'pem' });
}

function signAsDer(key: Hex, digest: Uint8Array, hasHighS = false): Uint8Array {
  const compact = secp256k1.sign(digest, hexToBytes(key), { prehash: false });
  const { r, s } = secp256k1.Signature.fromBytes(compact);
  return new secp256k1.Signature(r, hasHighS ? ORDER - s : s).toBytes('der');
}

/** Takes the bytes of the first number as they are, so that it can be wrong. The second one is 1. */
function derOf(first: readonly number[]): Uint8Array {
  const numbers = [2, first.length, ...first, 2, 1, 1];
  return Uint8Array.from([0x30, numbers.length, ...numbers]);
}

describe('CloudKmsKeyBackend', () => {
  const ed25519 = generateKeyPairSync('ed25519');
  const digest = randomBytes(32);
  const getKmsKey = vi.fn<(request: { readonly name: string }) => Promise<unknown>>();
  const asymmetricSign = vi.fn<(request: SignRequest) => Promise<unknown>>();
  let backend: CloudKmsKeyBackend;

  beforeEach(() => {
    getKmsKey.mockReset().mockImplementation(({ name }) => {
      const pem = {
        evm: pemOf(KEY),
        solana: ed25519.publicKey.export({ type: 'spki', format: 'pem' }),
      }[name];
      return Promise.resolve([{ pem }]);
    });
    asymmetricSign.mockReset();
    backend = new CloudKmsKeyBackend({
      getPublicKey: getKmsKey,
      asymmetricSign,
    } as unknown as KeyManagementServiceClient);
  });

  function answerWith(signDigest: (digest: Uint8Array) => Uint8Array | string): void {
    asymmetricSign.mockImplementation(({ digest: asked }) =>
      Promise.resolve([{ signature: signDigest(asked?.sha256 ?? new Uint8Array()) }]),
    );
  }

  it('knows the wallet and the public key of a key', async () => {
    expect(await backend.getSecp256k1Address('evm')).toBe(ADDRESS);
    expect(toHex(await backend.getSecp256k1PublicKey('evm'))).toBe(
      toHex(secp256k1.getPublicKey(hexToBytes(KEY))),
    );
  });

  it('asks for a public key only once', async () => {
    answerWith((asked) => signAsDer(KEY, asked));

    await backend.getSecp256k1Address('evm');
    await backend.signSecp256k1Digest('evm', digest);

    expect(getKmsKey).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (asked: Uint8Array) => Uint8Array | string]>([
    ['with the low s', (asked) => signAsDer(KEY, asked)],
    ['with the high s', (asked) => signAsDer(KEY, asked, true)],
    ['in base64', (asked) => Buffer.from(signAsDer(KEY, asked)).toString('base64')],
  ])('gives the signature that the key gives here when KMS answers %s', async (_, signDigest) => {
    const local = new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: { evm: KEY } });
    answerWith(signDigest);

    expect(await backend.signSecp256k1Digest('evm', digest)).toEqual(
      await local.signSecp256k1Digest('evm', digest),
    );
  });

  it('refuses a signature of another key', async () => {
    answerWith((asked) => signAsDer(`0x${'11'.repeat(32)}`, asked));

    await expect(backend.signSecp256k1Digest('evm', digest)).rejects.toThrow(
      `did not match key address ${ADDRESS}`,
    );
  });

  it('refuses a signature that no key can have made', async () => {
    const xOfNoPoint = 5;
    answerWith(() => derOf([xOfNoPoint]));

    await expect(backend.signSecp256k1Digest('evm', digest)).rejects.toThrow('not on curve');
  });

  it.each([31, 33])('does not ask KMS to sign a digest of %i bytes', async (length) => {
    await expect(backend.signSecp256k1Digest('evm', randomBytes(length))).rejects.toThrow(
      '32-byte digest',
    );
    expect(asymmetricSign).not.toHaveBeenCalled();
  });

  it('signs a message with an Ed25519 key', async () => {
    const message = Buffer.from('a transaction');
    asymmetricSign.mockImplementation(({ data }) =>
      Promise.resolve([{ signature: sign(null, data ?? new Uint8Array(), ed25519.privateKey) }]),
    );

    const { signature, publicKey } = await backend.signEd25519Message('solana', message);

    expect(verify(null, message, ed25519.publicKey, signature)).toBe(true);
    expect(Buffer.from(publicKey).toString('base64url')).toBe(
      ed25519.publicKey.export({ format: 'jwk' }).x,
    );
  });

  it('fails when KMS answers without a key', async () => {
    getKmsKey.mockResolvedValue([{}]);

    await expect(backend.getSecp256k1Address('evm')).rejects.toThrow('empty PEM for evm');
    await expect(backend.getEd25519PublicKey('solana')).rejects.toThrow('empty PEM for solana');
  });

  it('fails when KMS answers without a signature', async () => {
    asymmetricSign.mockResolvedValue([{}]);

    await expect(backend.signSecp256k1Digest('evm', digest)).rejects.toThrow(/empty .*for evm/);
    await expect(backend.signEd25519Message('solana', digest)).rejects.toThrow(
      /empty .*for solana/,
    );
  });

  it.each([
    ['is cut off', (der: Uint8Array) => der.subarray(0, -1)],
    ['goes on after its end', (der: Uint8Array) => Uint8Array.from([...der, 0])],
    ['is empty', () => new Uint8Array()],
    ['holds a zero', () => derOf([0])],
    ['holds a number below zero', () => derOf([0x80])],
    ['holds a number with a needless zero before it', () => derOf([0, 1])],
    ['holds the order of the curve', () => derOf([0, ...numberToBytes(ORDER)])],
  ])('refuses a signature that %s', async (_, change) => {
    answerWith((asked) => change(signAsDer(KEY, asked)));

    await expect(backend.signSecp256k1Digest('evm', digest)).rejects.toThrow(
      'invalid DER signature',
    );
  });
});

describe('LocalDevKeyBackend', () => {
  it('refuses to run in production', () => {
    expect(
      () => new LocalDevKeyBackend({ nodeEnv: 'production', secp256k1Keys: { webhook: KEY } }),
    ).toThrow(/forbidden/);
  });

  it.each<[string, Hex]>([
    ['too short', '0x1234'],
    ['a digit too long', `${KEY}0`],
    ['not a number', `0x${'zz'.repeat(32)}`],
    ['zero', numberToHex(0n, { size: 32 })],
    ['the order of the curve', numberToHex(ORDER, { size: 32 })],
  ])('refuses a secp256k1 key that is %s, without showing it', (_, key) => {
    expect(
      () => new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: { webhook: key } }),
    ).toThrow(/^Invalid secp256k1 private key hex for key "webhook"$/);
  });

  it.each([31, 33])('does not sign a digest of %i bytes', async (length) => {
    const backend = new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: { evm: KEY } });

    await expect(backend.signSecp256k1Digest('evm', randomBytes(length))).rejects.toThrow(
      '32-byte digest',
    );
  });

  it.each(['seed', 'keypair'])('signs with the %s of an Ed25519 key', async (id) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const { d = '', x = '' } = privateKey.export({ format: 'jwk' });
    const [seed, publicKey] = [Buffer.from(d, 'base64url'), Buffer.from(x, 'base64url')];
    const keypair = Buffer.concat([seed, publicKey]);
    const backend = new LocalDevKeyBackend({ nodeEnv: 'test', ed25519Seeds: { seed, keypair } });
    const message = Buffer.from('a transaction');

    const signed = await backend.signEd25519Message(id, message);

    expect(toHex(signed.signature)).toBe(toHex(sign(null, message, privateKey)));
    expect(toHex(signed.publicKey)).toBe(toHex(publicKey));
  });

  it('names a key that it does not have', async () => {
    const backend = new LocalDevKeyBackend({ nodeEnv: 'test', secp256k1Keys: { webhook: KEY } });

    await expect(backend.getSecp256k1Address('evm')).rejects.toThrow('"evm"');
    await expect(backend.signSecp256k1Digest('evm', randomBytes(32))).rejects.toThrow('"evm"');
    await expect(backend.signEd25519Message('solana', randomBytes(32))).rejects.toThrow('"solana"');
  });
});
