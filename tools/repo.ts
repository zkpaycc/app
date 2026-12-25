import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface Violation {
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface Match {
  readonly file: string;
  readonly line: number;
  readonly found: string;
}

/** The files that are in git or would be added to it. The patterns are git pathspecs, where `*` also matches `/`. */
export function listFiles(rootDir: string, ...patterns: readonly string[]): string[] {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '--', ...patterns],
    { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return listed
    .split('\0')
    .filter((file) => file !== '' && fs.existsSync(path.join(rootDir, file)))
    .sort();
}

export function readFile(rootDir: string, file: string): string {
  return fs.readFileSync(path.join(rootDir, file), 'utf8');
}

/** Everything in these files that the pattern matches, or its group when it has one. */
export function findMatches(rootDir: string, files: readonly string[], pattern: RegExp): Match[] {
  return files.flatMap((file) => {
    const content = readFile(rootDir, file);
    return Array.from(content.matchAll(pattern), ({ 0: match, 1: group, index }) => ({
      file,
      line: content.slice(0, index).split('\n').length,
      found: group ?? match,
    }));
  });
}

/** Prints what a check found. Anything at all fails the command. */
export function report(violations: readonly Violation[], allFine: string): void {
  for (const { file, line, message } of violations) {
    console.error(`FAIL ${file}${line === undefined ? '' : `:${String(line)}`} ${message}`);
  }
  if (violations.length > 0) process.exitCode = 1;
  else console.log(`OK: ${allFine}`);
}
