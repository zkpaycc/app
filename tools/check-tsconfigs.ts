import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { listFiles, report, type Violation } from './repo.ts';

const STRICT_FLAGS = [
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

interface Package {
  readonly folder: string;
  readonly name: string;
  readonly dependencies: readonly string[];
}

/** The options are those of the file together with those of every file it extends. */
function readTsconfig(file: string): ts.ParsedCommandLine {
  const { config } = ts.readConfigFile(file, (name) => ts.sys.readFile(name)) as { readonly config?: unknown };
  return ts.parseJsonConfigFileContent(config, ts.sys, path.dirname(file));
}

function checkFlags(rootDir: string): Violation[] {
  return listFiles(rootDir, '*tsconfig*.json').flatMap((file) => {
    const { options } = readTsconfig(path.join(rootDir, file));
    return [
      ...STRICT_FLAGS.filter((flag) => options[flag] !== true),
      ...PARTS_OF_STRICT.filter((flag) => options[flag] === false),
    ].map((flag) => ({ file, message: `"${flag}" has to stay on` }));
  });
}

function listPackages(rootDir: string): Package[] {
  return listFiles(rootDir, 'apps/*package.json', 'libs/*package.json').map((file) => {
    const { name, dependencies = {} } = JSON.parse(fs.readFileSync(path.join(rootDir, file), 'utf8')) as {
      readonly name: string;
      readonly dependencies?: Readonly<Record<string, string>>;
    };
    return { folder: path.dirname(file), name, dependencies: Object.keys(dependencies) };
  });
}

/** Of the packages only: the root references all of them, to build them. */
function checkReferences(rootDir: string): Violation[] {
  const packages = listPackages(rootDir);
  return packages.flatMap(({ folder, dependencies }) => {
    const file = path.join(folder, 'tsconfig.json');
    const { projectReferences = [] } = readTsconfig(path.join(rootDir, file));
    const referenced = projectReferences.map((reference) => path.relative(rootDir, reference.path));
    const needed = packages.filter(({ name }) => dependencies.includes(name)).map((found) => found.folder);
    const unneeded = referenced.filter((target) => !needed.includes(target));
    const missing = needed.filter((target) => !referenced.includes(target));
    return [
      ...unneeded.map((target) => `references ${target}, which is no dependency in package.json`),
      ...missing.map((target) => `has to reference ${target}, a dependency in package.json`),
    ].map((message) => ({ file, message }));
  });
}

export function checkTsconfigs(rootDir: string): Violation[] {
  return [...checkFlags(rootDir), ...checkReferences(rootDir)];
}

if (import.meta.main) {
  report(checkTsconfigs(process.cwd()), 'every tsconfig is strict and references what its package depends on');
}
