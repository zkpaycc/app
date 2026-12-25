import { describe, expect, it } from 'vitest';
import { findWeakWorkflows } from './check-workflows.ts';
import { THIS_REPO, repoWith } from './test-repo.ts';

const CI = '.github/workflows/ci.yml';
const AUDIT = '      - run: pnpm audit --prod --audit-level=high\n';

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
    const root = repoWith({ [CI]: `${AUDIT}      - uses: ${action} # a note\n` });

    expect(findWeakWorkflows(root)).toEqual([
      { file: CI, line: 2, message: `"${action}" needs an exact version, such as @v1.2.3` },
    ]);
  });

  it.each(['actions/checkout@v7.0.1', './.github/actions/setup'])('accepts the action %s', (action) => {
    expect(findWeakWorkflows(repoWith({ [CI]: `${AUDIT}      - uses: ${action}\n` }))).toEqual([]);
  });

  it('looks into our own actions too', () => {
    const root = repoWith({ [CI]: AUDIT, '.github/actions/setup/action.yml': '    - uses: actions/cache@v6\n' });

    expect(findWeakWorkflows(root)).toHaveLength(1);
  });

  it.each(['secrets.CLOUD_TOKEN', 'id-token: write'])(
    'refuses "%s", because whoever takes over GitHub could deploy with it',
    (login) => {
      expect(findWeakWorkflows(repoWith({ [CI]: `${AUDIT}        env: { A: \${{ ${login} }} }\n` }))).toEqual([
        { file: CI, line: 2, message: `"${login}" lets GitHub log in somewhere. A person deploys, not a workflow` },
      ]);
    },
  );

  it.each([
    ['is commented out', CI, `# ${AUDIT.trim()}\n`],
    ['lets everything pass', CI, `${AUDIT.trimEnd()} || true\n`],
    ['is in another workflow', '.github/workflows/build.yml', AUDIT],
  ])('refuses a repo whose dependency audit %s', (_case, workflow, content) => {
    expect(findWeakWorkflows(repoWith({ [workflow]: content }))).toEqual([
      { file: CI, message: 'has to run "pnpm audit --prod --audit-level=high"' },
    ]);
  });
});
