import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MigrationInterface, QueryRunner } from 'typeorm';
import { ALL_V2_MIGRATIONS } from '../migrations/index.js';

export interface MigrationAllowlistEntry {
  readonly migration: string;
  readonly statement: string;
  readonly reason: string;
}

export interface MigrationLintViolation {
  readonly migration: string;
  readonly rule: string;
  readonly statement: string;
}

const DESTRUCTIVE_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
  { name: 'DROP TABLE', regex: /\bDROP\s+TABLE\b/i },
  { name: 'DROP COLUMN', regex: /\bDROP\s+COLUMN\b/i },
  { name: 'RENAME COLUMN', regex: /\bRENAME\s+COLUMN\b/i },
  { name: 'RENAME TO', regex: /\bRENAME\s+TO\b/i },
  { name: 'ALTER COLUMN TYPE', regex: /\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i },
];

export function collapseSqlWhitespace(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function createRecordingQueryRunner(
  migrationName: string,
  captured: string[],
): QueryRunner {
  const target: Record<string, unknown> = {
    query(sql: string): Promise<void> {
      captured.push(sql);
      return Promise.resolve();
    },
  };
  return new Proxy(target, {
    get(obj, prop, receiver): unknown {
      if (prop === 'query') {
        return Reflect.get(obj, prop, receiver);
      }
      if (prop === 'then') return undefined;
      throw new Error(
        `Migration "${migrationName}" called disallowed QueryRunner.${String(prop)}(); migrations must use raw queryRunner.query() only (API-02).`,
      );
    },
  }) as unknown as QueryRunner;
}

/**
 * Expand-only migration linter (`API-02`):
 * - Executes every migration's `up()` against a strict recording stub `QueryRunner`.
 * - Never inspects `down()`.
 * - Fails on `DROP TABLE`, `DROP COLUMN`, `RENAME COLUMN`, `RENAME TO`, or `ALTER COLUMN ... TYPE`
 *   unless an exact `(migration, collapsed statement)` entry exists in `allowlist`.
 */
export async function lintMigrations(
  migrations: readonly (new () => MigrationInterface)[],
  allowlist: readonly MigrationAllowlistEntry[] = [],
): Promise<MigrationLintViolation[]> {
  const allowSet = new Set(
    allowlist.map((entry) => `${entry.migration}::${collapseSqlWhitespace(entry.statement)}`),
  );
  const violations: MigrationLintViolation[] = [];

  for (const MigrationCtor of migrations) {
    const instance = new MigrationCtor();
    const migrationName = instance.name ?? MigrationCtor.name;
    const statements: string[] = [];
    const runner = createRecordingQueryRunner(migrationName, statements);

    await instance.up(runner);

    for (const rawSql of statements) {
      const normalized = collapseSqlWhitespace(rawSql);
      if (allowSet.has(`${migrationName}::${normalized}`)) {
        continue;
      }
      for (const pattern of DESTRUCTIVE_PATTERNS) {
        if (pattern.regex.test(normalized)) {
          violations.push({
            migration: migrationName,
            rule: pattern.name,
            statement: normalized,
          });
        }
      }
    }
  }

  return violations;
}

async function runCli(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const allowlistPath = resolve(here, '../../migrations-allowlist.json');
  const raw = readFileSync(allowlistPath, 'utf8');
  const allowlist = JSON.parse(raw) as MigrationAllowlistEntry[];
  const violations = await lintMigrations(ALL_V2_MIGRATIONS, allowlist);
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(
        `Expand-only migration violation in ${v.migration} [${v.rule}]: ${v.statement}\n`,
      );
    }
    process.exit(1);
  }
  process.stdout.write(
    `OK: ${String(ALL_V2_MIGRATIONS.length)} migration(s) passed expand-only lint\n`,
  );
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
