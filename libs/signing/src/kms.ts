import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  Point,
  Signature,
  getPublicKey,
  recoverPublicKey,
  signAsync,
} from '@noble/secp256k1';
import { formatEip55Address } from '@zkpay/family-evm';
import type { Address, Hex } from 'viem';

const SECP256K1_N = Point.CURVE().n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;

export interface Secp256k1SignatureResult {
  readonly r: Uint8Array; // 32 bytes
  readonly s: Uint8Array; // 32 bytes (strictly low-s: s <= n/2)
  readonly recovery: 0 | 1;
  readonly address: Address;
  readonly compressedPublicKey: Uint8Array; // 33 bytes
}

export interface Ed25519SignatureResult {
  readonly signature: Uint8Array; // 64 bytes
  readonly publicKey: Uint8Array; // 32 bytes
}

export interface KeyBackend {
  getSecp256k1Address(keyId: string): Promise<Address>;
  getSecp256k1PublicKey(keyId: string): Promise<Uint8Array>;
  signSecp256k1Digest(keyId: string, digest32: Uint8Array): Promise<Secp256k1SignatureResult>;
  getEd25519PublicKey(keyId: string): Promise<Uint8Array>;
  signEd25519Message(keyId: string, message: Uint8Array): Promise<Ed25519SignatureResult>;
}

function bigintToBytes32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (const b of bytes) {
    out = (out << 8n) | BigInt(b);
  }
  return out;
}

export function uncompressedSecp256k1ToEvmAddress(uncompressed65: Uint8Array): Address {
  if (uncompressed65.length !== 65 || uncompressed65[0] !== 0x04) {
    throw new RangeError('Expected 65-byte uncompressed secp256k1 public key');
  }
  const addr20 = keccak_256(uncompressed65.subarray(1)).subarray(12);
  return formatEip55Address(addr20) as Address;
}

/**
 * Formats `(r, s, recovery)` as 65-byte `0x`-prefixed Ethereum `r || s || v` hex (`v = 27 | 28`).
 */
export function formatEvmSignatureHex(sig: Pick<Secp256k1SignatureResult, 'r' | 's' | 'recovery'>): Hex {
  const out = new Uint8Array(65);
  out.set(sig.r, 0);
  out.set(sig.s, 32);
  out[64] = sig.recovery + 27;
  return `0x${Buffer.from(out).toString('hex')}`;
}

/**
 * Decodes an ASN.1 DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`) returned by Cloud KMS
 * and normalizes `s` to low-`s` (`s <= n/2`) per `05-backend/webhooks.md` & `sweeper.md`.
 */
export function decodeDerSecp256k1(der: Uint8Array): {
  readonly r: bigint;
  readonly s: bigint;
  readonly normalizedFromHighS: boolean;
} {
  let offset = 0;
  if (der[offset] !== 0x30) {
    throw new Error('Invalid DER signature: missing SEQUENCE tag');
  }
  offset += 1;
  let seqLen = der[offset] ?? 0;
  offset += 1;
  if ((seqLen & 0x80) !== 0) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes < 1 || lenBytes > 2) throw new Error('Invalid DER signature length');
    seqLen = 0;
    for (let i = 0; i < lenBytes; i += 1) {
      seqLen = (seqLen << 8) | (der[offset] ?? 0);
      offset += 1;
    }
  }
  if (offset + seqLen !== der.length) {
    throw new Error('Invalid DER signature: length mismatch');
  }

  const readInt = (): bigint => {
    if (der[offset] !== 0x02) {
      throw new Error('Invalid DER signature: missing INTEGER tag');
    }
    offset += 1;
    const len = der[offset] ?? 0;
    offset += 1;
    if (len <= 0 || offset + len > der.length) {
      throw new Error('Invalid DER signature: invalid INTEGER length');
    }
    let slice = der.subarray(offset, offset + len);
    offset += len;
    if (slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length > 32) {
      throw new Error('Invalid DER signature: integer exceeds 32 bytes');
    }
    return bytesToBigInt(slice);
  };

  const r = readInt();
  let s = readInt();
  if (offset !== der.length) {
    throw new Error('Invalid DER signature: trailing bytes');
  }
  if (r <= 0n || r >= SECP256K1_N || s <= 0n || s >= SECP256K1_N) {
    throw new Error('Invalid DER signature: r or s out of curve range');
  }

  let normalizedFromHighS = false;
  if (s > SECP256K1_HALF_N) {
    s = SECP256K1_N - s;
    normalizedFromHighS = true;
  }

  return { r, s, normalizedFromHighS };
}

/**
 * Extracts raw uncompressed 65-byte secp256k1 or 32-byte Ed25519 public key bytes from a SPKI PEM
 * returned by Cloud KMS `GetPublicKey`.
 */
export function extractRawPublicKeyFromPem(pem: string, expectedLen: 32 | 65): Uint8Array {
  const spki = createPublicKey(pem).export({ type: 'spki', format: 'der' });
  const raw = spki.subarray(spki.length - expectedLen);
  if (raw.length !== expectedLen) {
    throw new Error(`Unexpected SPKI public key length: expected trailing ${String(expectedLen)} bytes`);
  }
  return Uint8Array.from(raw);
}

/**
 * Production Cloud KMS backend (`SWP-03`, `D-137`, `D-167`):
 * - `EC_SIGN_SECP256K1_SHA256` (HSM) for EVM sweeps, EIP-712 webhooks, and Sui sweeps.
 * - `EC_SIGN_ED25519` (SOFTWARE) for Solana sweeps and deposit ATA pre-funding.
 */
export class CloudKmsKeyBackend implements KeyBackend {
  private readonly client: KeyManagementServiceClient;
  private readonly secpPubCache = new Map<
    string,
    { readonly address: Address; readonly compressed: Uint8Array }
  >();
  private readonly ed25519PubCache = new Map<string, Uint8Array>();

  constructor(client?: KeyManagementServiceClient) {
    this.client = client ?? new KeyManagementServiceClient();
  }

  private async loadSecp256k1Meta(
    keyName: string,
  ): Promise<{ readonly address: Address; readonly compressed: Uint8Array }> {
    const cached = this.secpPubCache.get(keyName);
    if (cached !== undefined) return cached;

    const [pub] = await this.client.getPublicKey({ name: keyName });
    if (pub.pem === undefined || pub.pem === null) {
      throw new Error(`Cloud KMS GetPublicKey returned empty PEM for ${keyName}`);
    }
    const uncompressed65 = extractRawPublicKeyFromPem(pub.pem, 65);
    const address = uncompressedSecp256k1ToEvmAddress(uncompressed65);
    const compressed = Point.fromBytes(uncompressed65).toBytes(true);
    const entry = { address, compressed };
    this.secpPubCache.set(keyName, entry);
    return entry;
  }

  async getSecp256k1Address(keyName: string): Promise<Address> {
    return (await this.loadSecp256k1Meta(keyName)).address;
  }

  async getSecp256k1PublicKey(keyName: string): Promise<Uint8Array> {
    return (await this.loadSecp256k1Meta(keyName)).compressed;
  }

  async signSecp256k1Digest(
    keyName: string,
    digest32: Uint8Array,
  ): Promise<Secp256k1SignatureResult> {
    if (digest32.length !== 32) {
      throw new RangeError('signSecp256k1Digest requires exactly 32-byte digest');
    }
    const meta = await this.loadSecp256k1Meta(keyName);
    const [resp] = await this.client.asymmetricSign({
      name: keyName,
      digest: { sha256: digest32 },
    });
    if (resp.signature === undefined || resp.signature === null) {
      throw new Error(`Cloud KMS AsymmetricSign returned empty signature for ${keyName}`);
    }
    const derBytes =
      typeof resp.signature === 'string'
        ? Uint8Array.from(Buffer.from(resp.signature, 'base64'))
        : Uint8Array.from(resp.signature);

    const { r, s } = decodeDerSecp256k1(derBytes);
    let matchedRecovery: 0 | 1 | undefined;
    for (const candidate of [0, 1] as const) {
      try {
        const sig = new Signature(r, s, candidate);
        const recPub = recoverPublicKey(sig.toBytes('recovered'), digest32, {
          prehash: false,
          isCompressed: false,
        });
        if (uncompressedSecp256k1ToEvmAddress(recPub) === meta.address) {
          matchedRecovery = candidate;
          break;
        }
      } catch {
        continue;
      }
    }
    if (matchedRecovery === undefined) {
      throw new Error(`Cloud KMS signature recovery did not match key address ${meta.address}`);
    }

    return {
      r: bigintToBytes32(r),
      s: bigintToBytes32(s),
      recovery: matchedRecovery,
      address: meta.address,
      compressedPublicKey: meta.compressed,
    };
  }

  async getEd25519PublicKey(keyName: string): Promise<Uint8Array> {
    const cached = this.ed25519PubCache.get(keyName);
    if (cached !== undefined) return cached;

    const [pub] = await this.client.getPublicKey({ name: keyName });
    if (pub.pem === undefined || pub.pem === null) {
      throw new Error(`Cloud KMS GetPublicKey returned empty PEM for ${keyName}`);
    }
    const raw32 = extractRawPublicKeyFromPem(pub.pem, 32);
    this.ed25519PubCache.set(keyName, raw32);
    return raw32;
  }

  async signEd25519Message(keyName: string, message: Uint8Array): Promise<Ed25519SignatureResult> {
    const publicKey = await this.getEd25519PublicKey(keyName);
    const [resp] = await this.client.asymmetricSign({
      name: keyName,
      data: message,
    });
    if (resp.signature === undefined || resp.signature === null) {
      throw new Error(`Cloud KMS AsymmetricSign returned empty Ed25519 signature for ${keyName}`);
    }
    const sigBytes =
      typeof resp.signature === 'string'
        ? Uint8Array.from(Buffer.from(resp.signature, 'base64'))
        : Uint8Array.from(resp.signature);
    if (sigBytes.length !== 64) {
      throw new Error(`Unexpected Ed25519 signature length: ${String(sigBytes.length)}`);
    }
    return { signature: sigBytes, publicKey };
  }
}

// RFC 8410 PKCS#8 DER prefix for a 32-byte raw Ed25519 private seed
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export interface LocalDevKeyConfig {
  readonly secp256k1Keys?: Readonly<Record<string, Hex>>;
  readonly ed25519Seeds?: Readonly<Record<string, Uint8Array>>;
  readonly nodeEnv?: string;
}

/**
 * Local development & test key backend ONLY. Strictly refuses to instantiate when `NODE_ENV=production`.
 * Uses RFC 6979 low-`s` `@noble/secp256k1` signing and Node 26 native Ed25519.
 */
export class LocalDevKeyBackend implements KeyBackend {
  private readonly secpKeys = new Map<
    string,
    { readonly priv: Uint8Array; readonly address: Address; readonly compressed: Uint8Array }
  >();
  private readonly edKeys = new Map<
    string,
    { readonly keyObj: KeyObject; readonly publicKey: Uint8Array }
  >();

  constructor(config: LocalDevKeyConfig) {
    const nodeEnv = config.nodeEnv ?? process.env['NODE_ENV'] ?? 'development';
    if (nodeEnv === 'production') {
      throw new Error('LocalDevKeyBackend is strictly forbidden when NODE_ENV=production');
    }

    for (const [id, privHex] of Object.entries(config.secp256k1Keys ?? {})) {
      const clean = privHex.startsWith('0x') ? privHex.slice(2) : privHex;
      if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
        throw new RangeError(`Invalid secp256k1 private key hex for key "${id}"`);
      }
      const priv = Uint8Array.from(Buffer.from(clean, 'hex'));
      const uncompressed = getPublicKey(priv, false);
      const compressed = getPublicKey(priv, true);
      const address = uncompressedSecp256k1ToEvmAddress(uncompressed);
      this.secpKeys.set(id, { priv, address, compressed });
    }

    for (const [id, seedOrPair] of Object.entries(config.ed25519Seeds ?? {})) {
      const seed32 = seedOrPair.length === 64 ? seedOrPair.subarray(0, 32) : seedOrPair;
      if (seed32.length !== 32) {
        throw new RangeError(`Invalid Ed25519 key length for "${id}": expected 32 or 64 bytes`);
      }
      const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32);
      pkcs8.set(ED25519_PKCS8_PREFIX, 0);
      pkcs8.set(seed32, ED25519_PKCS8_PREFIX.length);
      const keyObj = createPrivateKey({
        key: Buffer.from(pkcs8),
        format: 'der',
        type: 'pkcs8',
      });
      const spki = createPublicKey(keyObj).export({ format: 'der', type: 'spki' });
      const publicKey = Uint8Array.from(spki.subarray(spki.length - 32));
      this.edKeys.set(id, { keyObj, publicKey });
    }
  }

  getSecp256k1Address(keyId: string): Promise<Address> {
    const entry = this.secpKeys.get(keyId);
    if (entry === undefined) {
      return Promise.reject(new Error(`Unknown local secp256k1 key "${keyId}"`));
    }
    return Promise.resolve(entry.address);
  }

  getSecp256k1PublicKey(keyId: string): Promise<Uint8Array> {
    const entry = this.secpKeys.get(keyId);
    if (entry === undefined) {
      return Promise.reject(new Error(`Unknown local secp256k1 key "${keyId}"`));
    }
    return Promise.resolve(entry.compressed);
  }

  async signSecp256k1Digest(
    keyId: string,
    digest32: Uint8Array,
  ): Promise<Secp256k1SignatureResult> {
    if (digest32.length !== 32) {
      throw new RangeError('signSecp256k1Digest requires exactly 32-byte digest');
    }
    const entry = this.secpKeys.get(keyId);
    if (entry === undefined) {
      throw new Error(`Unknown local secp256k1 key "${keyId}"`);
    }
    const rawRecovered = await signAsync(digest32, entry.priv, {
      prehash: false,
      lowS: true,
      format: 'recovered',
    });
    const sig = Signature.fromBytes(rawRecovered, 'recovered');
    const rec = sig.recovery;
    if (rec !== 0 && rec !== 1) {
      throw new Error(`Unexpected recovery id ${String(rec)}`);
    }
    return {
      r: bigintToBytes32(sig.r),
      s: bigintToBytes32(sig.s),
      recovery: rec,
      address: entry.address,
      compressedPublicKey: entry.compressed,
    };
  }

  getEd25519PublicKey(keyId: string): Promise<Uint8Array> {
    const entry = this.edKeys.get(keyId);
    if (entry === undefined) {
      return Promise.reject(new Error(`Unknown local Ed25519 key "${keyId}"`));
    }
    return Promise.resolve(entry.publicKey);
  }

  signEd25519Message(keyId: string, message: Uint8Array): Promise<Ed25519SignatureResult> {
    const entry = this.edKeys.get(keyId);
    if (entry === undefined) {
      return Promise.reject(new Error(`Unknown local Ed25519 key "${keyId}"`));
    }
    const signature = Uint8Array.from(cryptoSign(null, message, entry.keyObj));
    return Promise.resolve({ signature, publicKey: entry.publicKey });
  }
}
