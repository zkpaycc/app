import fs from 'node:fs';
import path from 'node:path';
import { findMatches, listFiles, report, type Violation } from './repo.ts';

const HOME_PATH = /(?<![\w.-])(?:\/(?:Users|home)\/[\w.-]+\/|[A-Za-z]:\\{1,2}Users\\{1,2}[\w.-]+\\)/g;

function isText(file: string): boolean {
  return !fs.readFileSync(file).includes(0);
}

export function findHomePaths(rootDir: string): Violation[] {
  const files = listFiles(rootDir).filter((file) => isText(path.join(rootDir, file)));
  return findMatches(rootDir, files, HOME_PATH).map(({ file, line, found }) => ({
    file,
    line,
    message: `leads into the home directory "${found}", which nobody else has`,
  }));
}

if (import.meta.main) report(findHomePaths(process.cwd()), 'no file leads into a home directory');
