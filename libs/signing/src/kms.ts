import { createPublicKey } from 'node:crypto';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import type { ECDSASignature } from '@noble/curves/abstract/weierstrass.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, type Address, type Hex } from 'viem';
import { publicKeyToAddress } from 'viem/accounts';

export interface Secp256k1SignatureResult {
  readonly r: Uint8Array; // 32 bytes
  readonly s: Uint8Array; // 32 bytes (strictly low-s: s <= n/2)
  readonly recovery: 0 | 1;
  readonly address: Address;
}

export interface Ed25519SignatureResult {
  readonly signature: Uint8Array; // 64 bytes
  readonly publicKey: Uint8Array; // 32 bytes
}

interface Secp256k1PublicKey {
  readonly address: Address;
  readonly compressed: Uint8Array;
}

interface LocalSecp256k1Key extends Secp256k1PublicKey {
  readonly privateKey: Uint8Array;
}

interface LocalEd25519Key {
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
}

export interface KeyBackend {
  getSecp256k1Address(keyId: string): Promise<Address>;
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
  address: Address,
): Secp256k1SignatureResult {
  const recovery = ([0, 1] as const).find((candidate) => {
    const publicKey = signature.addRecoveryBit(candidate).recoverPublicKey(digest32);
    return publicKeyToAddress(`0x${publicKey.toHex(false)}`) === address;
  });
  if (recovery === undefined) {
    throw new Error(`The signature did not match key address ${address}`);
  }
  const bytes = signature.toBytes('compact');
  return { r: bytes.slice(0, 32), s: bytes.slice(32), recovery, address };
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

function describeSecp256k1Key(uncompressed: Uint8Array): Secp256k1PublicKey {
  return {
    address: publicKeyToAddress(bytesToHex(uncompressed)),
    compressed: secp256k1.Point.fromBytes(uncompressed).toBytes(true),
  };
}

function assertDigest(digest32: Uint8Array): void {
  if (digest32.length !== 32) {
    throw new RangeError('signSecp256k1Digest requires exactly 32-byte digest');
  }
}

export class CloudKmsKeyBackend implements KeyBackend {
  private readonly secp256k1Keys = new Map<string, Secp256k1PublicKey>();
  private readonly ed25519Keys = new Map<string, Uint8Array>();

  constructor(private readonly client = new KeyManagementServiceClient()) {}

  async getSecp256k1Address(keyName: string): Promise<Address> {
    return (await this.readSecp256k1Key(keyName)).address;
  }

  async getSecp256k1PublicKey(keyName: string): Promise<Uint8Array> {
    return (await this.readSecp256k1Key(keyName)).compressed;
  }

  /** KMS calls the digest a SHA-256 one, but signs any 32 bytes. */
  async signSecp256k1Digest(
    keyName: string,
    digest32: Uint8Array,
  ): Promise<Secp256k1SignatureResult> {
    assertDigest(digest32);
    const { address } = await this.readSecp256k1Key(keyName);
    const der = await this.requestSignature({ name: keyName, digest: { sha256: digest32 } });
    return describeSignature(lowerS(parseDer(der)), digest32, address);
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

  private async readSecp256k1Key(keyName: string): Promise<Secp256k1PublicKey> {
    const known = this.secp256k1Keys.get(keyName);
    if (known !== undefined) return known;
    const key = describeSecp256k1Key(await this.requestPublicKey(keyName, 65));
    this.secp256k1Keys.set(keyName, key);
    return key;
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

export interface LocalDevKeyConfig {
  readonly secp256k1Keys?: Readonly<Record<string, Hex>>;
  readonly ed25519Seeds?: Readonly<Record<string, Uint8Array>>;
  readonly nodeEnv?: string;
}

export class LocalDevKeyBackend implements KeyBackend {
  private readonly secp256k1Keys: ReadonlyMap<string, LocalSecp256k1Key>;
  private readonly ed25519Keys: ReadonlyMap<string, LocalEd25519Key>;

  constructor({ nodeEnv, secp256k1Keys = {}, ed25519Seeds = {} }: LocalDevKeyConfig) {
    if ((nodeEnv ?? process.env['NODE_ENV']) === 'production') {
      throw new Error('LocalDevKeyBackend is strictly forbidden when NODE_ENV=production');
    }
    this.secp256k1Keys = new Map(
      Object.entries(secp256k1Keys).map(([id, key]) => [id, parseSecp256k1Key(id, key)]),
    );
    this.ed25519Keys = new Map(
      Object.entries(ed25519Seeds).map(([id, seed]) => [id, parseEd25519Key(id, seed)]),
    );
  }

  async getSecp256k1Address(keyId: string): Promise<Address> {
    return (await findKey(this.secp256k1Keys, keyId, 'secp256k1')).address;
  }

  async getSecp256k1PublicKey(keyId: string): Promise<Uint8Array> {
    return (await findKey(this.secp256k1Keys, keyId, 'secp256k1')).compressed;
  }

  async signSecp256k1Digest(
    keyId: string,
    digest32: Uint8Array,
  ): Promise<Secp256k1SignatureResult> {
    assertDigest(digest32);
    const { privateKey, address } = await findKey(this.secp256k1Keys, keyId, 'secp256k1');
    const signature = secp256k1.sign(digest32, privateKey, { prehash: false });
    return describeSignature(secp256k1.Signature.fromBytes(signature), digest32, address);
  }

  async getEd25519PublicKey(keyId: string): Promise<Uint8Array> {
    return (await findKey(this.ed25519Keys, keyId, 'Ed25519')).publicKey;
  }

  async signEd25519Message(keyId: string, message: Uint8Array): Promise<Ed25519SignatureResult> {
    const { seed, publicKey } = await findKey(this.ed25519Keys, keyId, 'Ed25519');
    return { signature: ed25519.sign(message, seed), publicKey };
  }
}

function parseSecp256k1Key(id: string, key: Hex): LocalSecp256k1Key {
  const digits = key.replace(/^0x/, '');
  const privateKey = Uint8Array.from(Buffer.from(digits, 'hex'));
  if (digits.length !== 64 || !secp256k1.utils.isValidSecretKey(privateKey)) {
    throw new RangeError(`Invalid secp256k1 private key hex for key "${id}"`);
  }
  return { privateKey, ...describeSecp256k1Key(secp256k1.getPublicKey(privateKey, false)) };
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
