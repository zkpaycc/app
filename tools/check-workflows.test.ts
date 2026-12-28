import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import vitestConfig from '../vitest.config.ts';
import { findWeakWorkflows } from './check-workflows.ts';
import { THIS_REPO, repoWith } from './test-repo.ts';

const CI = '.github/workflows/ci.yml';
const AUDIT = 'pnpm audit --prod --audit-level=high';

function workflow(extraSteps = '', topLevel = '', extraJobs = ''): string {
  return [
    'name: ci',
    'on: push',
    topLevel,
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    `      - run: ${AUDIT}`,
    extraSteps,
    extraJobs,
  ]
    .filter((part) => part !== '')
    .join('\n')
    .concat('\n');
}

describe('the check of the GitHub workflows', () => {
  it('passes on this repo', () => {
    expect(findWeakWorkflows(THIS_REPO)).toEqual([]);
  });

  it.each([
    'actions/checkout@v7',
    'actions/checkout@main',
    'actions/checkout@0ad4b8fadaa221de15dcec353f45205ec38ea70b',
    'actions/checkout@v7.0.1@sha256:abc',
    'docker://alpine:latest',
  ])('refuses the action %s, which can change or says nothing', (action) => {
    const root = repoWith({ [CI]: workflow(`      - uses: ${action} # a note`) });

    expect(findWeakWorkflows(root)).toEqual([
      { file: CI, line: 8, message: `"${action}" needs an exact version, such as @v1.2.3` },
    ]);
  });

  it.each(['actions/checkout@v7.0.1', './.github/actions/setup'])('accepts the action %s', (action) => {
    expect(findWeakWorkflows(repoWith({ [CI]: workflow(`      - uses: ${action}`) }))).toEqual([]);
  });

  it('looks into our own actions and .yaml workflows too', () => {
    const root = repoWith({
      [CI]: workflow(),
      '.github/actions/setup/action.yml': 'runs:\n  using: composite\n  steps:\n    - uses: actions/cache@v6\n',
      '.github/workflows/deploy.yaml': 'name: deploy\non: push\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n',
    });

    expect(findWeakWorkflows(root).map(({ file }) => file)).toEqual([
      '.github/actions/setup/action.yml',
      '.github/workflows/deploy.yaml',
    ]);
  });

  it.each([
    ['secrets.CLOUD_TOKEN', workflow('      - run: echo ok\n        env:\n          A: ${{ secrets.CLOUD_TOKEN }}')],
    ["secrets['X']", workflow("      - run: echo ok\n        env:\n          A: ${{ secrets['X'] }}")],
    ['toJSON(secrets)', workflow('      - run: echo ok\n        env:\n          A: ${{ toJSON(secrets) }}')],
    ['bare secrets in if:', workflow("      - if: secrets.CLOUD_TOKEN != ''\n        run: echo ok")],
    ['secrets: inherit', workflow('', '', '  deploy:\n    uses: org/repo/.github/workflows/deploy.yml@v1.0.0\n    secrets: inherit')],
    ['permissions: write-all', workflow('', 'permissions: write-all')],
    ['id-token: write', workflow('', 'permissions:\n  id-token: write')],
    ["quoted 'id-token'", workflow('', "permissions:\n  'id-token': write")],
    ["quoted 'write'", workflow('', "permissions:\n  id-token: 'write'")],
    ['id-token: read', workflow('', 'permissions:\n  id-token: read')],
  ])('refuses %s, because whoever takes over GitHub could deploy with it', (_case, content) => {
    const violations = findWeakWorkflows(repoWith({ [CI]: content }));

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      file: CI,
      message: expect.stringContaining('lets GitHub log in somewhere. A person deploys, not a workflow') as string,
    });
  });

  it('accepts id-token: none, read-all, plain text mentioning secrets and non-secret expressions', () => {
    const content = workflow(
      [
        "      - if: contains(github.event.pull_request.title, 'secrets') && needs.check-secrets.result == 'success'",
        '        run: echo "no secrets here"',
        '        env:',
        '          A: ${{ vars.my_secrets }}',
      ].join('\n'),
      "permissions:\n  contents: read\n  'id-token': 'none'",
    );

    expect(findWeakWorkflows(repoWith({ [CI]: content }))).toEqual([]);
  });

  it('refuses a .yaml workflow that uses secrets or id-token', () => {
    const root = repoWith({
      [CI]: workflow(),
      '.github/workflows/release.yaml': 'name: release\non: push\npermissions:\n  id-token: write\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n',
    });

    expect(findWeakWorkflows(root)).toEqual([
      {
        file: '.github/workflows/release.yaml',
        line: 4,
        message: '"id-token: write" lets GitHub log in somewhere. A person deploys, not a workflow',
      },
    ]);
  });

  it.each([
    ['is commented out', CI, `name: ci\non: push\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      # - run: ${AUDIT}\n      - run: echo ok\n`],
    ['lets everything pass', CI, `name: ci\non: push\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${AUDIT} || true\n`],
    ['is in another workflow', '.github/workflows/build.yml', workflow()],
  ])('refuses a repo whose dependency audit %s', (_case, file, content) => {
    expect(findWeakWorkflows(repoWith({ [file]: content }))).toEqual([
      { file: CI, message: `has to run "${AUDIT}"` },
    ]);
  });

  it('runs unit tests separately, shards integration tests contiguously, and gates verify on every split job', () => {
    const doc = parse(fs.readFileSync(path.join(THIS_REPO, CI), 'utf8')) as {
      readonly jobs: {
        readonly 'build-and-types': {
          readonly steps: readonly { readonly run?: string }[];
        };
        readonly tests: {
          readonly strategy: { readonly matrix: { readonly shard: readonly number[] } };
          readonly steps: readonly { readonly run?: string }[];
        };
        readonly verify: { readonly needs: readonly string[] };
      };
    };
    const shards = doc.jobs.tests.strategy.matrix.shard;
    const expected = Array.from({ length: shards.length }, (_, index) => index + 1);
    expect(shards).toEqual(expected);

    const unitStep = doc.jobs['build-and-types'].steps.find((step) => step.run?.includes('--project=unit'));
    expect(unitStep).toBeDefined();

    const shardStep = doc.jobs.tests.steps.find((step) => step.run?.includes('--shard='));
    expect(shardStep?.run).toContain(`--project=integration --shard=\${{ matrix.shard }}/${String(shards.length)}`);
    expect(doc.jobs.verify.needs).toEqual(['security', 'lint', 'build-and-types', 'tests']);
  });

  it('defines disjoint unit and integration projects in vitest.config.ts', () => {
    interface ProjectConfig {
      readonly test?: {
        readonly name?: string;
        readonly globalSetup?: string | readonly string[];
        readonly include?: readonly string[];
        readonly exclude?: readonly string[];
      };
    }
    const projects = (vitestConfig as { readonly test?: { readonly projects?: readonly ProjectConfig[] } })
      .test?.projects;
    expect(projects).toBeDefined();
    const list = projects ?? [];
    expect(list.map((project) => project.test?.name)).toEqual(['unit', 'integration']);

    const [unit, integration] = list;
    expect(unit?.test?.globalSetup).toBeUndefined();
    expect(integration?.test?.globalSetup).toBeDefined();

    const unitInclude = unit?.test?.include ?? [];
    const integrationExclude = integration?.test?.exclude ?? [];
    expect(unitInclude.length).toBeGreaterThan(0);
    for (const pattern of unitInclude) {
      expect(integrationExclude, pattern).toContain(pattern);
    }
  });
});
