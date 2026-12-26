import { readFileSync } from 'node:fs';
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
  parseDatabaseConfig,
} from '@app/domain';
import { createAppDataSource } from '../data-source.js';
import { DATABASE_LIMITS } from '../database-limits.js';
import { PaymentEntity } from '../entities/index.js';
import { idColumnsOf } from '../id-columns.js';
import { assertLocalDatabase } from '../local-database.js';

interface FormatVector {
  readonly name: string;
  readonly id: string;
  readonly digest: string;
  readonly paymentRef: string;
}

const VECTORS_FILE = new URL('../../seed/format-vectors.json', import.meta.url);

/** Their deposits are invented, so they must never reach a database that others use. */
export async function seedFormatVectors(
  databaseUrl: string,
): Promise<{ readonly inserted: number; readonly total: number }> {
  assertLocalDatabase(databaseUrl);

  const vectors = JSON.parse(readFileSync(VECTORS_FILE, 'utf8')) as FormatVector[];
  const suiRefMap = createRegistryClient(getSnapshot()).getSuiNetworkRefMap();
  const payments = vectors.map((vector) => toPayment(vector, suiRefMap));

  const dataSource = createAppDataSource(databaseUrl, DATABASE_LIMITS.migrate);
  await dataSource.initialize();
  try {
    const inserted = await dataSource
      .createQueryBuilder()
      .insert()
      .into(PaymentEntity)
      .values(payments)
      .orIgnore()
      .returning('digest')
      .execute();
    return { inserted: (inserted.raw as readonly unknown[]).length, total: payments.length };
  } finally {
    await dataSource.destroy();
  }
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

if (import.meta.main) {
  const { inserted, total } = await seedFormatVectors(parseDatabaseConfig(process.env).DATABASE_URL);
  console.log(`Added ${String(inserted)} of ${String(total)} payments`);
}
