import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  decodeId,
  digest as computeDigest,
  familyNameByCode,
  paymentRef,
  toCaip10,
  toCaip19,
  toCaip2,
} from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import {
  MAX_RFC3339_EPOCH_SECONDS,
  canonicalWatchAddressForFamily,
  depositByteLengthForFamily,
  extractRawTermsBytes,
  formatFamilyRawBytes,
} from '@app/domain';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from '../data-source.js';

interface FormatVector {
  readonly name: string;
  readonly id: string;
  readonly digest: string;
  readonly paymentRef: string;
}

const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);

export function assertLocalDatabaseUrl(databaseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error(`Invalid DATABASE_URL for seed: ${databaseUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to run placeholder seed against non-local host "${host}". Seed is restricted to localhost/testcontainers (API-02).`,
    );
  }
}

/**
 * Idempotently seeds the 6 canonical format-vector payments (one per family) (`API-02`).
 * Strictly refuses non-local database URLs.
 */
export async function seedFormatVectors(
  dataSource: DataSource,
  databaseUrl: string,
): Promise<{ readonly inserted: number; readonly total: number }> {
  assertLocalDatabaseUrl(databaseUrl);

  const here = dirname(fileURLToPath(import.meta.url));
  const vectorsPath = resolve(here, '../../seed/format-vectors.json');
  const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as FormatVector[];

  const prefix = new TextEncoder().encode('zkpay-seed');
  const suiRefMap = createRegistryClient(getSnapshot()).getSuiNetworkRefMap();
  let inserted = 0;

  for (const vec of vectors) {
    const decoded = decodeId(vec.id);
    const actualDigest = computeDigest(decoded.payload);
    const actualDigestHex = Buffer.from(actualDigest).toString('hex');
    if (actualDigestHex !== vec.digest) {
      throw new Error(`Seed vector ${vec.name} digest mismatch`);
    }
    const actualRef = paymentRef(actualDigest);
    if (actualRef !== vec.paymentRef) {
      throw new Error(`Seed vector ${vec.name} ref mismatch`);
    }

    const { fields } = decoded;
    const family = familyNameByCode(fields.family);
    if (family === undefined) {
      throw new Error(`Unknown family code ${String(fields.family)} in ${vec.name}`);
    }
    const network = toCaip2(family, fields.networkRef, suiRefMap);
    const asset = toCaip19(family, fields.networkRef, decoded.terms.asset, suiRefMap);
    const destDisplay = formatFamilyRawBytes(family, fields.destination);
    const destCaip10 = toCaip10(family, fields.networkRef, destDisplay, suiRefMap);
    if (network === undefined || asset === undefined || destCaip10 === undefined) {
      throw new Error(`Failed to compute CAIP identifiers for seed vector ${vec.name}`);
    }

    const rawTermsBytes = extractRawTermsBytes(decoded.payload);

    const seedHashInput = new Uint8Array(prefix.length + actualDigest.length);
    seedHashInput.set(prefix, 0);
    seedHashInput.set(actualDigest, prefix.length);
    const seedHash = keccak_256(seedHashInput);
    const depLen = depositByteLengthForFamily(family);
    const depositBytes = Buffer.from(seedHash.subarray(0, depLen));
    const depositAddress = `seed:${depositBytes.toString('hex')}`;
    const watchAddress = canonicalWatchAddressForFamily(family, depositAddress);
    const rawRef = actualRef.replace(/-/g, '');

    const result: Array<{ digest: Buffer }> = await dataSource.query(
      `
      INSERT INTO payments (
        digest, id_bytes, format, family, scheme, network_ref, network,
        anchor, destination, destination_caip10, nonce, terms, asset,
        amount, quote_expiry, deposit_bytes, deposit_address, watch_address, ref,
        kind, livemode, registered_via
      ) VALUES (
        $1, $2, 2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11, $12,
        $13, $14, $15, $16, $17, $18,
        'single', true, 'seed'
      )
      ON CONFLICT (digest) DO NOTHING
      RETURNING digest
      `,
      [
        Buffer.from(actualDigest),
        Buffer.from(decoded.payload),
        family,
        fields.scheme,
        Buffer.from(fields.networkRef),
        network,
        Buffer.from(fields.anchor),
        Buffer.from(fields.destination),
        destCaip10,
        Buffer.from(fields.nonce),
        Buffer.from(rawTermsBytes),
        asset,
        decoded.terms.amount !== undefined ? decoded.terms.amount.toString(10) : null,
        decoded.terms.quoteExpiry !== undefined &&
        decoded.terms.quoteExpiry <= MAX_RFC3339_EPOCH_SECONDS
          ? new Date(Number(decoded.terms.quoteExpiry) * 1000)
          : null,
        depositBytes,
        depositAddress,
        watchAddress,
        rawRef,
      ],
    );
    if (result.length > 0) inserted += 1;
  }

  return { inserted, total: vectors.length };
}

async function runCli(): Promise<void> {
  const databaseUrl = process.env['DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    process.stderr.write('Error: DATABASE_URL is required\n');
    process.exit(1);
  }
  const ds = createAppDataSource(databaseUrl);
  await ds.initialize();
  try {
    const res = await seedFormatVectors(ds, databaseUrl);
    process.stdout.write(
      `Seeded ${String(res.inserted)} new payment(s) (${String(res.total)} vectors total)\n`,
    );
  } finally {
    await ds.destroy();
  }
}

const isDirectExec =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExec) {
  runCli().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
