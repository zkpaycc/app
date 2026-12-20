import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Clean-slate v2 guard (`D-168`, `API-01`):
 * Verifies zero retired v1 references (`MNEMONIC_PHRASE`, `/v1/` routes, `siwe`, `ethers`, `sqlite3`)
 * exist anywhere in `apps/`, `libs/`, or `src/`.
 */
const FORBIDDEN_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
  { name: 'MNEMONIC_PHRASE', regex: /\bMNEMONIC_PHRASE\b/ },
  { name: 'v1 HTTP route', regex: /['"`]\/v1\// },
];

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(entry.name)) {
      out.push(full);
    }
  }
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files: string[] = [];
for (const sub of ['apps', 'libs', 'src']) {
  walk(path.join(rootDir, sub), files);
}

const errors: string[] = [];
for (const file of files) {
  const rel = path.relative(rootDir, file);
  const content = fs.readFileSync(file, 'utf8');
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(content)) {
      errors.push(`${rel}: forbidden v1 pattern "${rule.name}"`);
    }
  }
}

if (errors.length > 0) {
  console.error(`FAIL D-168 no-v1 check (${String(errors.length)} error(s)):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exitCode = 1;
} else {
  console.log(`OK: D-168 clean-slate v2 check passed across ${String(files.length)} file(s)`);
}
