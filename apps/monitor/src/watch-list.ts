import { readFile } from 'node:fs/promises';
import type { RegistryProvider } from '@app/chain';
import { PaymentEntity } from '@app/db';
import type { DataSource } from 'typeorm';
import { PaymentIds, type ParsedId } from './payment-ids.js';

const INSERTED_AT_ONCE = 1_000;

export interface WatchListOptions {
  readonly filePath: string;
  readonly dataSource: DataSource;
  readonly registry: RegistryProvider;
  readonly readers: ReadonlyMap<string, unknown>;
}

interface OnLine<T> {
  readonly line: number;
  readonly value: T;
}

/** Stores the payments whose ids a file lists, one on a line. One bad line keeps all of them out. */
export async function storeWatchList({
  filePath,
  dataSource,
  registry,
  readers,
}: WatchListOptions): Promise<{ readonly listed: number; readonly added: number }> {
  const ids = new PaymentIds(registry, readers);
  const texts = listTexts(await readFile(filePath, 'utf8'));
  const listed = byDigest(await convertAll(texts, (text) => ids.parse(text)));
  const known = await findKnownDigests(dataSource, [...listed.keys()]);
  const unknown = [...listed].flatMap(([digest, id]) => (known.has(digest) ? [] : [id]));
  const payments = await convertAll(unknown, (id) => ids.toPayment(id));
  await insertAll(
    dataSource,
    payments.map(({ value }) => ({ ...value, registeredVia: 'selfhost' })),
  );
  return { listed: listed.size, added: payments.length };
}

function listTexts(content: string): OnLine<string>[] {
  return content
    .split('\n')
    .map((text, index) => ({ line: index + 1, value: text.trim() }))
    .filter(({ value }) => value !== '' && !value.startsWith('#'));
}

function byDigest(ids: readonly OnLine<ParsedId>[]): Map<string, OnLine<ParsedId>> {
  return new Map(ids.map((id) => [id.value.digest.toString('hex'), id]));
}

/** Names every line that fails, so that a long list is not fixed one line and restart at a time. */
async function convertAll<From, To>(
  items: readonly OnLine<From>[],
  convert: (value: From) => To | Promise<To>,
): Promise<OnLine<To>[]> {
  const results = await Promise.all(
    items.map(async ({ line, value }) => {
      try {
        return { line, value: await convert(value) };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { problem: `line ${String(line)}: ${reason}` };
      }
    }),
  );
  const problems = results.flatMap((result) => ('problem' in result ? [result.problem] : []));
  if (problems.length > 0) {
    throw new Error(['WATCH_IDS_PATH lists ids that cannot be watched', ...problems].join('\n'));
  }
  return results.flatMap((result) => ('problem' in result ? [] : [result]));
}

async function findKnownDigests(
  dataSource: DataSource,
  digests: readonly string[],
): Promise<ReadonlySet<string>> {
  const rows = await dataSource.query<{ digest: Buffer }[]>(
    'SELECT digest FROM payments WHERE digest = ANY($1::bytea[])',
    [digests.map((digest) => Buffer.from(digest, 'hex'))],
  );
  return new Set(rows.map(({ digest }) => digest.toString('hex')));
}

function insertAll(
  dataSource: DataSource,
  payments: readonly Partial<PaymentEntity>[],
): Promise<void> {
  return dataSource.transaction(async (manager) => {
    for (let start = 0; start < payments.length; start += INSERTED_AT_ONCE) {
      const values = payments.slice(start, start + INSERTED_AT_ONCE);
      const insert = manager.createQueryBuilder().insert().into(PaymentEntity).values(values);
      await insert.orIgnore().execute();
    }
  });
}
