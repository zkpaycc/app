import path from 'node:path';
import ts from 'typescript';
import { listFiles, report, type Violation } from './repo.ts';

export const STRICT_FLAGS = [
  'strict',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'noPropertyAccessFromIndexSignature',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
] as const;

/** `strict` turns these on, and a file can still turn each of them off. */
const PARTS_OF_STRICT = [
  'alwaysStrict',
  'noImplicitAny',
  'noImplicitThis',
  'strictBindCallApply',
  'strictBuiltinIteratorReturn',
  'strictFunctionTypes',
  'strictNullChecks',
  'strictPropertyInitialization',
  'useUnknownInCatchVariables',
] as const;

/** The options of a file together with those of every file it extends. */
function readOptions(file: string): ts.CompilerOptions {
  const { config } = ts.readConfigFile(file, (name) => ts.sys.readFile(name)) as { readonly config?: unknown };
  return ts.parseJsonConfigFileContent(config, ts.sys, path.dirname(file)).options;
}

export function checkTsconfigs(rootDir: string): Violation[] {
  return listFiles(rootDir, '*tsconfig*.json').flatMap((file) => {
    const options = readOptions(path.join(rootDir, file));
    return [
      ...STRICT_FLAGS.filter((flag) => options[flag] !== true),
      ...PARTS_OF_STRICT.filter((flag) => options[flag] === false),
    ].map((flag) => ({ file, message: `"${flag}" has to stay on` }));
  });
}

if (import.meta.main) report(checkTsconfigs(process.cwd()), 'every tsconfig keeps the strict flags on');
