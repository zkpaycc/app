import siphash from 'siphash';
import type { CuckooFilterMessage } from './messages.js';

const ENTRIES_PER_BUCKET = 4;
const FINGERPRINT_BITS = 16;
const MAX_LOAD = 0.95;
const MAX_KICKS = 500;
const HASH_SEED = 0x796c_6c77_7374_6e21n;
const SEED_LOW = Number(HASH_SEED & 0xffff_ffffn);
const SEED_HIGH = Number(HASH_SEED >> 32n);
const HASH_KEY = Uint32Array.of(SEED_LOW, SEED_HIGH, SEED_HIGH, SEED_LOW);

/** What every table needs to know about a key, whatever its size. */
export interface HashedKey {
  readonly fingerprint: number;
  readonly hash: number;
}

export function hashKey(key: Uint8Array): HashedKey {
  const message = new Uint8Array(8 + key.length);
  message[0] = key.length;
  message.set(key, 8);
  const { h, l } = siphash.hash(HASH_KEY, message);
  return { fingerprint: (h & 0xffff) || 1, hash: l };
}

/**
 * A compressed set of account keys, two bytes for each entry. It never misses a key it holds, and
 * matches about one other key in 10,000.
 *
 * Yellowstone servers hash the same way, so every constant and step here is part of the protocol:
 * https://github.com/rpcpool/yellowstone-grpc/tree/master/yellowstone-grpc-proto/src/cuckoo
 */
export class CuckooFilter {
  private readonly fingerprints: Uint16Array;
  private readonly bucketCount: number;

  constructor(capacity: number) {
    const buckets = Math.ceil(capacity / (MAX_LOAD * ENTRIES_PER_BUCKET));
    this.bucketCount = 2 ** Math.ceil(Math.log2(Math.max(1, buckets)));
    this.fingerprints = new Uint16Array(this.bucketCount * ENTRIES_PER_BUCKET);
  }

  has({ fingerprint, hash }: HashedKey): boolean {
    const bucket = this.toBucket(hash);
    return (
      this.findSlot(bucket, fingerprint) !== undefined ||
      this.findSlot(this.otherBucket(bucket, fingerprint), fingerprint) !== undefined
    );
  }

  /** Returns false, and leaves the filter as it was, when there is no room for the key. */
  add({ fingerprint, hash }: HashedKey): boolean {
    const bucket = this.toBucket(hash);
    return (
      this.placeInFreeSlot(bucket, fingerprint) ||
      this.placeInFreeSlot(this.otherBucket(bucket, fingerprint), fingerprint) ||
      this.placeByMovingOthers(bucket, fingerprint)
    );
  }

  toMessage(): CuckooFilterMessage {
    const data = new Uint8Array(this.fingerprints.byteLength);
    const view = new DataView(data.buffer);
    this.fingerprints.forEach((fingerprint, slot) => {
      view.setUint16(slot * 2, fingerprint, true);
    });
    return {
      data,
      bucketCount: this.bucketCount,
      entriesPerBucket: ENTRIES_PER_BUCKET,
      fingerprintBits: FINGERPRINT_BITS,
      hashSeed: HASH_SEED,
    };
  }

  private otherBucket(bucket: number, fingerprint: number): number {
    return bucket ^ this.toBucket(hashFingerprint(fingerprint));
  }

  private toBucket(hashLow: number): number {
    return (hashLow & (this.bucketCount - 1)) >>> 0;
  }

  private findSlot(bucket: number, fingerprint: number): number | undefined {
    const first = bucket * ENTRIES_PER_BUCKET;
    for (let slot = first; slot < first + ENTRIES_PER_BUCKET; slot += 1) {
      if (this.fingerprints[slot] === fingerprint) return slot;
    }
    return undefined;
  }

  private placeInFreeSlot(bucket: number, fingerprint: number): boolean {
    const free = this.findSlot(bucket, 0);
    if (free === undefined) return false;
    this.fingerprints[free] = fingerprint;
    return true;
  }

  private placeByMovingOthers(startBucket: number, startFingerprint: number): boolean {
    const swaps: number[] = [];
    let bucket = startBucket;
    let fingerprint = startFingerprint;
    for (let kick = 0; kick < MAX_KICKS; kick += 1) {
      const slot = bucket * ENTRIES_PER_BUCKET + ((kick + fingerprint) % ENTRIES_PER_BUCKET);
      fingerprint = this.swap(slot, fingerprint);
      swaps.push(slot);
      bucket = this.otherBucket(bucket, fingerprint);
      if (this.placeInFreeSlot(bucket, fingerprint)) return true;
    }
    for (const slot of swaps.reverse()) fingerprint = this.swap(slot, fingerprint);
    return false;
  }

  private swap(slot: number, fingerprint: number): number {
    const previous = this.fingerprints[slot] ?? 0;
    this.fingerprints[slot] = fingerprint;
    return previous;
  }
}

function hashFingerprint(fingerprint: number): number {
  return siphash.hash(HASH_KEY, Uint8Array.of(fingerprint & 0xff, fingerprint >> 8)).l;
}
