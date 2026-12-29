import { describe, expect, it } from 'vitest';
import { findHomePaths } from './check-paths.ts';
import { THIS_REPO, repoWith } from './test-repo.ts';

describe('the check of paths into a home directory', () => {
  it('passes on this repo', () => {
    expect(findHomePaths(THIS_REPO)).toEqual([]);
  });

  it.each([
    ['macOS', ['', 'Users', 'alice', 'code'].join('/')],
    ['Linux', ['', 'home', 'alice', 'code'].join('/')],
    ['Windows', ['C:', 'Users', 'alice', 'code'].join('\\')],
    ['Windows in a JSON string', ['C:', 'Users', 'alice', 'code'].join('\\\\')],
  ])('names the file and the line of a path on %s', (_system, path) => {
    const root = repoWith({ 'docs/setup.md': `# Setup\n\nOpen \`${path}\` first.\n` });

    expect(findHomePaths(root)).toEqual([
      {
        file: 'docs/setup.md',
        line: 3,
        message: expect.stringContaining('alice') as string,
      },
    ]);
  });

  it.each(['~/code', '$HOME/code', '/Users/<name>/code', 'https://api.zkpay.cc/home/alice/'])(
    'passes on %s, which names nobody',
    (path) => {
      expect(findHomePaths(repoWith({ 'README.md': `Open ${path} first.` }))).toEqual([]);
    },
  );

  it('leaves out binary files', () => {
    const path = ['', 'Users', 'alice', 'code'].join('/');

    expect(findHomePaths(repoWith({ 'program.so': `\0ELF ${path}` }))).toEqual([]);
  });
});
