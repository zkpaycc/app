import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import type { StreamableFile } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import { csvFile, jsonFile, readPages, type Columns } from './files.js';

interface Row {
  readonly name: string | null;
  readonly amount: number;
}

const COLUMNS: Columns<Row> = { name: ({ name }) => name, amount: ({ amount }) => amount };

const rowsFrom = (start: number, count: number): Row[] =>
  Array.from({ length: count }, (_, index) => ({ name: `row ${String(start + index)}`, amount: 1 }));

describe('a file that is sent while it is read', () => {
  let app: NestExpressApplication;
  let pages: () => AsyncIterable<readonly Row[]>;

  const serve = (path: string, open: () => Promise<StreamableFile>): void => {
    const adapter = app.getHttpAdapter();
    adapter.get(path, async (_request, response) => {
      await adapter.reply(response, await open());
    });
  };

  beforeAll(async () => {
    app = await NestFactory.create({ module: class FilesModule {} }, { logger: false });
    serve('/csv', () => csvFile('rows.csv', COLUMNS, pages()));
    serve('/json', () => jsonFile('rows.json', pages()));
    await app.listen(0);
  });

  beforeEach(() => {
    pages = async function* () {
      yield rowsFrom(1, 2);
      yield await Promise.resolve(rowsFrom(3, 1));
    };
  });

  afterAll(async () => {
    await app.close();
  });

  const download = (path: string) => request(app.getHttpServer()).get(path);

  it('has a line for the names of the columns and one for each row', async () => {
    const { status, headers, text } = await download('/csv');

    expect(status).toBe(200);
    expect(headers).toMatchObject({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="rows.csv"',
    });
    expect(text).toBe('name,amount\nrow 1,1\nrow 2,1\nrow 3,1\n');
  });

  it('is one JSON document', async () => {
    const { headers, text } = await download('/json');

    expect(headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="rows.json"',
    });
    expect(JSON.parse(text)).toEqual({ data: [...rowsFrom(1, 2), ...rowsFrom(3, 1)] });
  });

  it('is whole without a row', async () => {
    pages = async function* () {
      yield await Promise.resolve([]);
    };

    expect((await download('/csv')).text).toBe('name,amount\n');
    expect((await download('/json')).body).toEqual({ data: [] });
  });

  it.each([
    ['a formula', '=HYPERLINK("https://evil.example")', `"'=HYPERLINK(""https://evil.example"")"`],
    ['a plus', '+1', "'+1"],
    ['a minus', '-1', "'-1"],
    ['a function', '@SUM(A1)', "'@SUM(A1)"],
    ['a tab before a formula', '\t=1', "'\t=1"],
    ['a carriage return before a formula', '\r=1', `"'\r=1"`],
    ['a comma', 'a,b', '"a,b"'],
    ['a quote', 'a"b', '"a""b"'],
    ['a line break', 'a\nb', '"a\nb"'],
    ['nothing', null, ''],
    ['a formula sign inside', 'a=b', 'a=b'],
  ])('writes %s so that a spreadsheet shows it as text', async (_what, name, cell) => {
    pages = async function* () {
      yield await Promise.resolve([{ name, amount: 7 }]);
    };

    expect((await download('/csv')).text).toBe(`name,amount\n${cell},7\n`);
  });

  it('answers with an error when nothing could be read', async () => {
    // eslint-disable-next-line require-yield
    pages = async function* () {
      await Promise.reject(new Error('the database is down'));
    };

    const { status, headers } = await download('/csv');

    expect(status).toBe(500);
    expect(headers['content-disposition']).toBeUndefined();
  });

  it.each(['/csv', '/json'])('breaks off when it cannot be read to its end: %s', async (path) => {
    pages = async function* () {
      yield rowsFrom(1, 2);
      await Promise.reject(new Error('the database is down'));
    };

    await expect(download(path)).rejects.toThrow('aborted');
  });

  it('is not read any further when the caller hangs up', async () => {
    let read = 0;
    pages = async function* () {
      for (;;) {
        read += 1;
        yield await Promise.resolve(rowsFrom(1, 1_000));
      }
    };
    const { port } = app.getHttpServer().address() as AddressInfo;

    await new Promise<void>((resolve) => {
      get({ port, path: '/csv' }, (response) => {
        response.once('data', () => {
          response.destroy();
          resolve();
        });
      });
    });

    await eventually(async () => {
      const before = read;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(read).toBe(before);
    });
  });
});

describe('readPages', () => {
  it('reads a list to its end, each page after the one before', async () => {
    const all = rowsFrom(1, 5);
    const asked: unknown[] = [];

    const pages = readPages<Row>(({ after }) => {
      asked.push(after);
      const start = after === undefined ? 0 : Number(after.key);
      const next = start + 2;
      return Promise.resolve({
        rows: all.slice(start, next),
        next: next < all.length ? { time: '0', key: String(next) } : null,
      });
    });

    const seen: Row[] = [];
    for await (const page of pages) seen.push(...page);

    expect(seen).toEqual(all);
    expect(asked).toEqual([undefined, { time: '0', key: '2' }, { time: '0', key: '4' }]);
  });

  describe('for several files at once', () => {
    let log: string[];

    const readFile = async (name: string, readRows = () => Promise.resolve([])): Promise<void> => {
      const pages = readPages<Row>(async ({ after }) => {
        log.push(`${name} starts`);
        await setImmediate();
        log.push(`${name} ends`);
        return { rows: await readRows(), next: after === undefined ? { time: '0', key: '1' } : null };
      });
      for await (const _page of pages);
    };

    beforeEach(() => {
      log = [];
    });

    it('reads one page at a time, of each file in turn', async () => {
      await Promise.all([readFile('a'), readFile('b')]);

      const round = ['a starts', 'a ends', 'b starts', 'b ends'];
      expect(log).toEqual([...round, ...round]);
    });

    it('goes on with the others when one cannot be read', async () => {
      const files = [
        readFile('a', () => Promise.reject(new Error('the database is down'))),
        readFile('b'),
      ];

      await expect(files[0]).rejects.toThrow('the database is down');
      await files[1];

      expect(log.filter((line) => line === 'b ends')).toHaveLength(2);
    });
  });
});
