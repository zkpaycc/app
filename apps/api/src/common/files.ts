import { Readable } from 'node:stream';
import type { OwnerScope, Page, PageRequest, Place } from '@app/db';
import { createLogger } from '@app/domain';
import { StreamableFile } from '@nestjs/common';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { invalidRequest } from './input.js';

type Cell = string | number | boolean | null;

export type Columns<Row> = Readonly<Record<string, (row: Row) => Cell>>;

interface FileRange {
  readonly from: Date;
  readonly to: Date;
}

interface AskedRange {
  readonly from?: Date | undefined;
  readonly to?: Date | undefined;
}

const MAX_DAYS = 366;
const DAY_MS = 86_400_000;
const ROWS_PER_PAGE = 50;
const FILES_PER_MINUTE = 10;
const STARTS_A_FORMULA = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

const logger = createLogger('api');

/** A file can take minutes, and the api has only so many requests open at once. */
export function limitFiles({ merchantId }: OwnerScope, runtime: ApiRuntimeService): Promise<void> {
  return runtime.enforceRateLimit({
    key: `files:${merchantId}`,
    limit: FILES_PER_MINUTE,
    windowSeconds: 60,
  });
}

export function rangeOfFile({ from, to = new Date() }: AskedRange): FileRange {
  const earliest = new Date(to.getTime() - MAX_DAYS * DAY_MS);
  if (from !== undefined && from < earliest) {
    throw invalidRequest(
      `from must be at most ${String(MAX_DAYS)} days before to. Ask for a longer time in several files.`,
      'from',
    );
  }
  return { from: from ?? earliest, to };
}

export function fileName(subject: string, { from, to }: FileRange, extension: string): string {
  const day = (time: Date): string => time.toISOString().slice(0, 10);
  return `zkpay-${subject}_${day(from)}_${day(to)}.${extension}`;
}

/** Other requests wait while a page is worked on, so there is one at a time for all files together. */
export async function* readPages<Row, Next = Place>(
  read: (page: PageRequest<Next>) => Promise<Page<Row, Next>>,
): AsyncGenerator<readonly Row[]> {
  let after: Next | undefined;
  do {
    const page = { limit: ROWS_PER_PAGE, after };
    const { rows, next } = await inTurn(() => read(page));
    yield rows;
    after = next ?? undefined;
  } while (after !== undefined);
}

let lastTurn: Promise<unknown> = Promise.resolve();

function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(work, work);
  lastTurn = turn;
  return turn;
}

export function csvFile<Row>(
  name: string,
  columns: Columns<Row>,
  pages: AsyncIterable<readonly Row[]>,
): Promise<StreamableFile> {
  return sendWhileReading(name, 'text/csv; charset=utf-8', toCsv(columns, pages));
}

export function jsonFile<Row>(
  name: string,
  pages: AsyncIterable<readonly Row[]>,
): Promise<StreamableFile> {
  return sendWhileReading(name, 'application/json; charset=utf-8', toJson(pages));
}

/**
 * The first part is read before the answer starts, so a request that cannot work gets an error. When
 * a later part fails, the connection breaks, so that nobody takes the short file for a whole one.
 */
async function sendWhileReading(
  name: string,
  type: string,
  parts: AsyncGenerator<string>,
): Promise<StreamableFile> {
  const first = await parts.next();
  return new StreamableFile(Readable.from(continueFrom(first, parts)), {
    type,
    disposition: `attachment; filename="${name}"`,
  }).setErrorLogger((error) => {
    logger.error('file_broke_off', { name, error });
  });
}

async function* continueFrom<T>(
  first: IteratorResult<T>,
  rest: AsyncGenerator<T>,
): AsyncGenerator<T> {
  if (first.done !== true) yield first.value;
  yield* rest;
}

async function* toCsv<Row>(
  columns: Columns<Row>,
  pages: AsyncIterable<readonly Row[]>,
): AsyncGenerator<string> {
  const cells = Object.values(columns);
  let header = `${Object.keys(columns).join(',')}\n`;
  for await (const rows of pages) {
    const lines = rows.map((row) => `${cells.map((show) => toCell(show(row))).join(',')}\n`);
    yield header + lines.join('');
    header = '';
  }
}

async function* toJson<Row>(pages: AsyncIterable<readonly Row[]>): AsyncGenerator<string> {
  let before = '{"data":[';
  for await (const rows of pages) {
    if (rows.length === 0) continue;
    yield before + rows.map((row) => JSON.stringify(row)).join(',');
    before = ',';
  }
  yield before === ',' ? ']}' : `${before}]}`;
}

/** A spreadsheet runs a cell that starts like a formula, unless there is an apostrophe before it. */
function toCell(value: Cell): string {
  const text = value === null ? '' : String(value);
  const safe = STARTS_A_FORMULA.test(text) ? `'${text}` : text;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
