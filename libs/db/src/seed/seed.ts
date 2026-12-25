import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  decodeId,
  familyNameByCode,
  toCaip10,
  toCaip19,
  toCaip2,
  type SuiNetworkRefMap,
} from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import {
  MAX_RFC3339_EPOCH_SECONDS,
  canonicalWatchAddressForFamily,
  depositByteLengthForFamily,
  formatFamilyRawBytes,
} from '@app/domain';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from '../data-source.js';
import { PaymentEntity } from '../entities/index.js';
import { idColumnsOf } from '../id-columns.js';

interface FormatVector {
  readonly name: string;
  readonly id: string;
  readonly digest: string;
  readonly paymentRef: string;
}

const VECTORS_FILE = new URL('../../seed/format-vectors.json', import.meta.url);
const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);

function assertLocalDatabaseUrl(databaseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error(`Invalid DATABASE_URL for seed: ${databaseUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to run placeholder seed against non-local host "${host}". Seed is restricted to localhost/testcontainers.`,
    );
  }
}

export async function seedFormatVectors(
  dataSource: DataSource,
  databaseUrl: string,
): Promise<{ readonly inserted: number; readonly total: number }> {
  assertLocalDatabaseUrl(databaseUrl);

  const vectors = JSON.parse(readFileSync(VECTORS_FILE, 'utf8')) as FormatVector[];
  const suiRefMap = createRegistryClient(getSnapshot()).getSuiNetworkRefMap();
  const inserted = await dataSource
    .createQueryBuilder()
    .insert()
    .into(PaymentEntity)
    .values(vectors.map((vector) => toPayment(vector, suiRefMap)))
    .orIgnore()
    .returning('digest')
    .execute();
  return { inserted: (inserted.raw as readonly unknown[]).length, total: vectors.length };
}

function toPayment(
  { name, id, digest, paymentRef }: FormatVector,
  suiRefMap: SuiNetworkRefMap,
): Partial<PaymentEntity> {
  const decoded = decodeId(id);
  const columns = idColumnsOf(decoded);
  if (columns.digest.toString('hex') !== digest) {
    throw new Error(`Seed vector ${name} digest mismatch`);
  }
  if (columns.ref !== paymentRef.replace('-', '')) {
    throw new Error(`Seed vector ${name} ref mismatch`);
  }

  const { fields, terms } = decoded;
  const family = familyNameByCode(fields.family);
  if (family === undefined) {
    throw new Error(`Unknown family code ${String(fields.family)} in ${name}`);
  }
  const network = toCaip2(family, fields.networkRef, suiRefMap);
  const asset = toCaip19(family, fields.networkRef, terms.asset, suiRefMap);
  const destination = formatFamilyRawBytes(family, fields.destination);
  const destinationCaip10 = toCaip10(family, fields.networkRef, destination, suiRefMap);
  if (network === undefined || asset === undefined || destinationCaip10 === undefined) {
    throw new Error(`Failed to compute CAIP identifiers for seed vector ${name}`);
  }

  const depositBytes = placeholderDeposit(family, columns.digest);
  const depositAddress = `seed:${depositBytes.toString('hex')}`;
  return {
    ...columns,
    family,
    network,
    asset,
    destinationCaip10,
    quoteExpiry: quoteEndOf(terms.quoteExpiry),
    depositBytes,
    depositAddress,
    watchAddress: canonicalWatchAddressForFamily(family, depositAddress),
    kind: 'single',
    livemode: true,
    registeredVia: 'seed',
  };
}

function placeholderDeposit(family: string, digest: Buffer): Buffer {
  const hash = keccak_256(Buffer.concat([Buffer.from('zkpay-seed'), digest]));
  return Buffer.from(hash.subarray(0, depositByteLengthForFamily(family)));
}

function quoteEndOf(epochSeconds: bigint | undefined): Date | null {
  if (epochSeconds === undefined || epochSeconds > MAX_RFC3339_EPOCH_SECONDS) return null;
  return new Date(Number(epochSeconds) * 1_000);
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
