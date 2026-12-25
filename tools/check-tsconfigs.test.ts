import { describe, expect, it } from 'vitest';
import { checkTsconfigs } from './check-tsconfigs.ts';
import { listFiles } from './repo.ts';
import { THIS_REPO, repoWith } from './test-repo.ts';

const STRICT = {
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noPropertyAccessFromIndexSignature: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
};

function repoWithOptions(options: Readonly<Record<string, boolean>>): string {
  return repoWith({
    'tsconfig.base.json': JSON.stringify({ compilerOptions: STRICT }),
    'libs/kit/tsconfig.json': JSON.stringify({
      extends: '../../tsconfig.base.json',
      compilerOptions: options,
      include: ['src/**/*.ts'],
    }),
    'libs/kit/src/index.ts': 'export const x = 1;\n',
  });
}

describe('the check of the tsconfig files', () => {
  it('passes on this repo', () => {
    expect(checkTsconfigs(THIS_REPO)).toEqual([]);
  });

  it('looks at every package', () => {
    const packages = listFiles(THIS_REPO, 'apps/*package.json', 'libs/*package.json');
    const checked = listFiles(THIS_REPO, '*tsconfig*.json');

    expect(checked).toEqual(
      expect.arrayContaining(packages.map((file) => file.replace('package.json', 'tsconfig.json'))),
    );
  });

  it('accepts a package that takes over the strict flags', () => {
    expect(checkTsconfigs(repoWithOptions({}))).toEqual([]);
  });

  it.each([
    ...Object.keys(STRICT),
    'alwaysStrict',
    'noImplicitAny',
    'noImplicitThis',
    'strictBindCallApply',
    'strictBuiltinIteratorReturn',
    'strictFunctionTypes',
    'strictNullChecks',
    'strictPropertyInitialization',
    'useUnknownInCatchVariables',
  ])('refuses a package that turns %s off', (flag) => {
    expect(checkTsconfigs(repoWithOptions({ [flag]: false }))).toEqual([
      { file: 'libs/kit/tsconfig.json', message: `"${flag}" has to stay on` },
    ]);
  });

  it.each([
    ['has no options', '{}'],
    ['extends a file that is missing', '{ "extends": "./missing.json" }'],
    ['is not JSON', 'strict'],
  ])('refuses a file that %s', (_case, content) => {
    const violations = checkTsconfigs(repoWith({ 'tsconfig.json': content }));

    expect(violations).toHaveLength(Object.keys(STRICT).length);
  });
});
