import type { MigrationInterface, QueryRunner } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { lintMigrations } from './lint-migrations.js';

const DROP = 'ALTER TABLE payments DROP COLUMN legacy';

function migration(up: string, down = ''): new () => MigrationInterface {
  return class {
    name = 'Sample1';
    async up(runner: QueryRunner): Promise<void> {
      await runner.query(up);
    }
    async down(runner: QueryRunner): Promise<void> {
      await runner.query(down);
    }
  };
}

describe('lintMigrations', () => {
  it.each([
    ['DROP TABLE', 'DROP TABLE payments'],
    ['DROP COLUMN', DROP],
    ['RENAME COLUMN', 'ALTER TABLE payments RENAME COLUMN a TO b'],
    ['RENAME TO', 'ALTER TABLE payments RENAME TO invoices'],
    ['ALTER COLUMN TYPE', 'ALTER TABLE payments ALTER COLUMN a SET DATA TYPE text'],
  ])('refuses %s, which breaks the version that is still running', async (rule, statement) => {
    expect(await lintMigrations([migration(statement)])).toEqual([
      { migration: 'Sample1', rule, statement },
    ]);
  });

  it('lets a migration add things, and take them back', async () => {
    const added = migration('ALTER TABLE payments ADD COLUMN legacy text', DROP);

    expect(await lintMigrations([added])).toEqual([]);
  });

  it('lets a statement through that is on the list, whatever its line breaks', async () => {
    const listed = { migration: 'Sample1', statement: DROP, reason: 'nothing reads it' };

    expect(await lintMigrations([migration(DROP.replaceAll(' ', '\n  '))], [listed])).toEqual([]);
  });
});
