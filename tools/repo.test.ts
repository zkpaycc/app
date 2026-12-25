import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findMatches, listFiles } from './repo.ts';
import { repoWith } from './test-repo.ts';

describe('listFiles', () => {
  it('finds new files as well as those in git, in every folder', () => {
    const root = repoWith({ 'a.tf': '', 'live/modules/b.tf': '', 'live/modules/b.ts': '' });
    execFileSync('git', ['add', 'a.tf'], { cwd: root });

    expect(listFiles(root, '*.tf')).toEqual(['a.tf', 'live/modules/b.tf']);
  });

  it('leaves out what git ignores, such as builds and packages', () => {
    const root = repoWith({
      '.gitignore': 'node_modules/\ndist/\n',
      'dist/a.yml': '',
      'node_modules/dep/a.yml': '',
      'a.yml': '',
    });

    expect(listFiles(root, '*.yml')).toEqual(['a.yml']);
  });

  it('leaves out a file that is deleted but still in the index', () => {
    const root = repoWith({ 'a.tf': '', 'b.tf': '' });
    execFileSync('git', ['add', '.'], { cwd: root });
    fs.rmSync(path.join(root, 'a.tf'));

    expect(listFiles(root, '*.tf')).toEqual(['b.tf']);
  });
});

describe('findMatches', () => {
  const root = () => repoWith({ 'a.txt': 'fine\nbad: 1, bad: 2\n', 'b.txt': 'bad: 3\n' });

  it('names the file, the line and the text of every match', () => {
    expect(findMatches(root(), ['a.txt', 'b.txt'], /bad: \d/g)).toEqual([
      { file: 'a.txt', line: 2, found: 'bad: 1' },
      { file: 'a.txt', line: 2, found: 'bad: 2' },
      { file: 'b.txt', line: 1, found: 'bad: 3' },
    ]);
  });

  it('gives only the group of a pattern that has one', () => {
    expect(findMatches(root(), ['b.txt'], /bad: (\d)/g)).toEqual([{ file: 'b.txt', line: 1, found: '3' }]);
  });
});

describe('a check on the command line', () => {
  const check = (config: string) =>
    spawnSync(process.execPath, [path.join(import.meta.dirname, 'check-terraform.ts')], {
      cwd: repoWith({ 'terraform/main.tf': config }),
      encoding: 'utf8',
    });

  it('fails, and prints the file, the line and the reason', () => {
    const { status, stderr } = check('user {\n  password = "first"\n}\n');

    expect(stderr).toMatch(/^FAIL terraform\/main\.tf:2 "password": .+\n$/);
    expect(stderr).not.toContain('first');
    expect(status).toBe(1);
  });

  it('says so when all is fine', () => {
    const { status, stdout } = check('user {}\n');

    expect(stdout).toMatch(/^OK: /);
    expect(status).toBe(0);
  });
});
