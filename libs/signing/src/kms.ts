import { createPublicKey } from 'node:crypto';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import type { ECDSASignature } from '@noble/curves/abstract/weierstrass.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';

export interface Secp256k1SignatureResult {
  readonly r: Uint8Array; // 32 bytes
  readonly s: Uint8Array; // 32 bytes (strictly low-s: s <= n/2)
  readonly recovery: 0 | 1;
  readonly publicKey: Uint8Array; // 33-byte compressed secp256k1 public key
}

export interface Ed25519SignatureResult {
  readonly signature: Uint8Array; // 64 bytes
  readonly publicKey: Uint8Array; // 32 bytes
}

interface LocalSecp256k1Key {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array; // 33-byte compressed
}

interface LocalEd25519Key {
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
}

/** Curve-level Key Management Service interface (GCP Cloud KMS, AWS KMS, Vault, or local dev). */
export interface Kms {
  getSecp256k1PublicKey(keyId: string): Promise<Uint8Array>;
  signSecp256k1Digest(keyId: string, digest32: Uint8Array): Promise<Secp256k1SignatureResult>;
  getEd25519PublicKey(keyId: string): Promise<Uint8Array>;
  signEd25519Message(keyId: string, message: Uint8Array): Promise<Ed25519SignatureResult>;
}

function parseDer(der: Uint8Array): ECDSASignature {
  try {
    return secp256k1.Signature.fromBytes(der, 'der');
  } catch (cause) {
    throw new Error('Cloud KMS returned an invalid DER signature', { cause });
  }
}

/** Of the two values of `s` that are valid, chains take only the lower one. KMS gives either. */
function lowerS(signature: ECDSASignature): ECDSASignature {
  if (!signature.hasHighS()) return signature;
  return new secp256k1.Signature(signature.r, secp256k1.Point.Fn.neg(signature.s));
}

function describeSignature(
  signature: ECDSASignature,
  digest32: Uint8Array,
  publicKey: Uint8Array,
): Secp256k1SignatureResult {
  const expected = Buffer.from(publicKey);
  const recovery = ([0, 1] as const).find((candidate) => {
    const recovered = signature.addRecoveryBit(candidate).recoverPublicKey(digest32).toBytes(true);
    return expected.equals(recovered);
  });
  if (recovery === undefined) {
    throw new Error(
      `The signature did not match secp256k1 public key 0x${expected.toString('hex')}`,
    );
  }
  const bytes = signature.toBytes('compact');
  return { r: bytes.slice(0, 32), s: bytes.slice(32), recovery, publicKey };
}

/** The bytes of a public key are the last ones of its SPKI form. */
function readRawPublicKey(pem: string, length: 32 | 65): Uint8Array {
  const spki = createPublicKey(pem).export({ type: 'spki', format: 'der' });
  const raw = spki.subarray(spki.length - length);
  if (raw.length !== length) {
    throw new Error(`Unexpected SPKI public key length: expected trailing ${String(length)} bytes`);
  }
  return Uint8Array.from(raw);
}

function compressSecp256k1PublicKey(uncompressed: Uint8Array): Uint8Array {
  return secp256k1.Point.fromBytes(uncompressed).toBytes(true);
}

function assertDigest(digest32: Uint8Array): void {
  if (digest32.length !== 32) {
    throw new RangeError('signSecp256k1Digest requires exactly 32-byte digest');
  }
}

export class GcpKms implements Kms {
  private readonly secp256k1Keys = new Map<string, Uint8Array>();
  private readonly ed25519Keys = new Map<string, Uint8Array>();

  constructor(private readonly client = new KeyManagementServiceClient()) {}

  async getSecp256k1PublicKey(keyName: string): Promise<Uint8Array> {
    const known = this.secp256k1Keys.get(keyName);
    if (known !== undefined) return known;
    const publicKey = compressSecp256k1PublicKey(await this.requestPublicKey(keyName, 65));
    this.secp256k1Keys.set(keyName, publicKey);
    return publicKey;
  }

  /** KMS calls the digest a SHA-256 one, but signs any 32 bytes. */
  async signSecp256k1Digest(
    keyName: string,
    digest32: Uint8Array,
  ): Promise<Secp256k1SignatureResult> {
    assertDigest(digest32);
    const publicKey = await this.getSecp256k1PublicKey(keyName);
    const der = await this.requestSignature({ name: keyName, digest: { sha256: digest32 } });
    return describeSignature(lowerS(parseDer(der)), digest32, publicKey);
  }

  async getEd25519PublicKey(keyName: string): Promise<Uint8Array> {
    const known = this.ed25519Keys.get(keyName);
    if (known !== undefined) return known;
    const publicKey = await this.requestPublicKey(keyName, 32);
    this.ed25519Keys.set(keyName, publicKey);
    return publicKey;
  }

  async signEd25519Message(keyName: string, message: Uint8Array): Promise<Ed25519SignatureResult> {
    const publicKey = await this.getEd25519PublicKey(keyName);
    const signature = await this.requestSignature({ name: keyName, data: message });
    if (signature.length !== 64) {
      throw new Error(`Unexpected Ed25519 signature length: ${String(signature.length)}`);
    }
    return { signature, publicKey };
  }

  private async requestPublicKey(name: string, length: 32 | 65): Promise<Uint8Array> {
    const [{ pem }] = await this.client.getPublicKey({ name });
    if (pem === undefined || pem === null) {
      throw new Error(`Cloud KMS GetPublicKey returned empty PEM for ${name}`);
    }
    return readRawPublicKey(pem, length);
  }

  private async requestSignature(request: {
    readonly name: string;
    readonly digest?: { readonly sha256: Uint8Array };
    readonly data?: Uint8Array;
  }): Promise<Uint8Array> {
    const [{ signature }] = await this.client.asymmetricSign(request);
    if (signature === undefined || signature === null) {
      throw new Error(`Cloud KMS AsymmetricSign returned empty signature for ${request.name}`);
    }
    return typeof signature === 'string'
      ? Uint8Array.from(Buffer.from(signature, 'base64'))
      : Uint8Array.from(signature);
  }
}

export interface LocalKmsConfig {
  readonly secp256k1Keys?: Readonly<Record<string, string>>;
  readonly ed25519Seeds?: Readonly<Record<string, Uint8Array>>;
  readonly nodeEnv: string;
}

export class LocalKms implements Kms {
  private readonly secp256k1Keys: ReadonlyMap<string, LocalSecp256k1Key>;
  private readonly ed25519Keys: ReadonlyMap<string, LocalEd25519Key>;

  constructor({ nodeEnv, secp256k1Keys = {}, ed25519Seeds = {} }: LocalKmsConfig) {
    if (nodeEnv === 'production') {
      throw new Error('LocalKms is strictly forbidden when NODE_ENV=production');
    }
    this.secp256k1Keys = new Map(
      Object.entries(secp256k1Keys).map(([id, key]) => [id, parseSecp256k1Key(id, key)]),
    );
    this.ed25519Keys = new Map(
      Object.entries(ed25519Seeds).map(([id, seed]) => [id, parseEd25519Key(id, seed)]),
    );
  }

  async getSecp256k1PublicKey(keyId: string): Promise<Uint8Array> {
    return (await findKey(this.secp256k1Keys, keyId, 'secp256k1')).publicKey;
  }

  async signSecp256k1Digest(
    keyId: string,
    digest32: Uint8Array,
  ): Promise<Secp256k1SignatureResult> {
    assertDigest(digest32);
    const { privateKey, publicKey } = await findKey(this.secp256k1Keys, keyId, 'secp256k1');
    const signature = secp256k1.sign(digest32, privateKey, { prehash: false });
    return describeSignature(secp256k1.Signature.fromBytes(signature), digest32, publicKey);
  }

  async getEd25519PublicKey(keyId: string): Promise<Uint8Array> {
    return (await findKey(this.ed25519Keys, keyId, 'Ed25519')).publicKey;
  }

  async signEd25519Message(keyId: string, message: Uint8Array): Promise<Ed25519SignatureResult> {
    const { seed, publicKey } = await findKey(this.ed25519Keys, keyId, 'Ed25519');
    return { signature: ed25519.sign(message, seed), publicKey };
  }
}

function parseSecp256k1Key(id: string, key: string): LocalSecp256k1Key {
  const digits = key.replace(/^0x/, '');
  const privateKey = Uint8Array.from(Buffer.from(digits, 'hex'));
  if (!/^[0-9a-fA-F]{64}$/.test(digits) || !secp256k1.utils.isValidSecretKey(privateKey)) {
    throw new RangeError(`Invalid secp256k1 private key hex for key "${id}"`);
  }
  return { privateKey, publicKey: secp256k1.getPublicKey(privateKey, true) };
}

function parseEd25519Key(id: string, seedOrPair: Uint8Array): LocalEd25519Key {
  const seed = seedOrPair.length === 64 ? seedOrPair.subarray(0, 32) : seedOrPair;
  if (seed.length !== 32) {
    throw new RangeError(`Invalid Ed25519 key length for "${id}": expected 32 or 64 bytes`);
  }
  return { seed, publicKey: ed25519.getPublicKey(seed) };
}

function findKey<Key>(keys: ReadonlyMap<string, Key>, id: string, curve: string): Promise<Key> {
  const key = keys.get(id);
  return key === undefined
    ? Promise.reject(new Error(`Unknown local ${curve} key "${id}"`))
    : Promise.resolve(key);
}
