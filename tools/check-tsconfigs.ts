import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_TRUE_FLAGS = [
  'strict',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'noPropertyAccessFromIndexSignature',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
] as const;

function collectTsconfigs(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === '.nx') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsconfigs(full, out);
    } else if (/^tsconfig(\..+)?\.json$/.test(entry.name)) {
      out.push(full);
    }
  }
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tscBin = path.join(rootDir, 'node_modules', '.bin', 'tsc');
const files: string[] = [];
collectTsconfigs(rootDir, files);
files.sort();

const errors: string[] = [];
for (const file of files) {
  const rel = path.relative(rootDir, file);
  const raw = execFileSync(tscBin, ['--showConfig', '-p', file], { encoding: 'utf8' });
  const parsed = JSON.parse(raw) as { compilerOptions?: Record<string, unknown> };
  const opts = parsed.compilerOptions ?? {};
  for (const flag of REQUIRED_TRUE_FLAGS) {
    if (opts[flag] !== true) {
      errors.push(`${rel}: compilerOptions.${flag} must be true (got ${String(opts[flag])})`);
    }
  }
  if (opts['strictPropertyInitialization'] === false) {
    errors.push(`${rel}: strictPropertyInitialization: false is forbidden (D-153)`);
  }
}

if (errors.length > 0) {
  console.error(`FAIL D-153 tsconfig check (${String(errors.length)} error(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exitCode = 1;
} else {
  console.log(`OK: verified D-153 strict flags across ${String(files.length)} tsconfig file(s)`);
}
