import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  auditCiContent,
  auditDockerfileContent,
  auditImageTags,
  auditWorkflowContent,
  runSec07Audit,
} from './check-sec-07.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('tools/check-sec-07 hardening verifier (SEC-07, MON-11)', () => {
  it('passes on the live repository files', () => {
    const result = runSec07Audit(ROOT);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects 40-char commit SHAs, @sha256 digests, and :latest tags on actions and images', () => {
    const badWorkflow = `
jobs:
  x:
    services:
      db:
        image: postgres:latest
      cache:
        image: redis:8.12.2@sha256:abcdef0123456789
    steps:
      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567
      - uses: actions/setup-node@main
`;
    const wfErrors = auditWorkflowContent('bad.yml', badWorkflow);
    expect(wfErrors.length).toBeGreaterThanOrEqual(4);

    const badDocker = `
FROM node:latest AS build
RUN pnpm install
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:deadbeef AS runtime
HEALTHCHECK CMD true
`;
    const dockerErrors = auditDockerfileContent('Dockerfile', badDocker);
    expect(dockerErrors.length).toBeGreaterThanOrEqual(4);

    const badCompose = `
services:
  pg:
    image: postgres:latest
  rd:
    image: redis@sha256:1234
`;
    expect(auditImageTags('docker-compose.yml', badCompose)).toHaveLength(2);
  });

  it('rejects an image without a tag in a workflow, as in a compose file', () => {
    const services = 'services:\n  db:\n    image: postgres\n';

    expect(auditWorkflowContent('ci.yml', services)).toEqual(auditImageTags('ci.yml', services));
    expect(auditImageTags('ci.yml', services)).toHaveLength(1);
  });

  it('counts only steps that run, not commented-out ones', () => {
    const steps = ['- run: pnpm audit --prod --audit-level=high', '- run: |', '    pnpm check:sec-07'];

    expect(auditCiContent('ci.yml', steps.join('\n'))).toEqual([]);
    expect(auditCiContent('ci.yml', steps.map((line) => `# ${line}`).join('\n'))).toHaveLength(2);
  });

  it('fails when ci.yml is renamed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-sec-07-'));
    onTestFinished(() => {
      fs.rmSync(root, { recursive: true });
    });
    for (const file of runSec07Audit(ROOT).checkedFiles) {
      fs.cpSync(path.join(ROOT, file), path.join(root, file));
    }
    expect(runSec07Audit(root).errors).toEqual([]);

    fs.renameSync(path.join(root, '.github/workflows/ci.yml'), path.join(root, '.github/workflows/build.yml'));

    expect(() => runSec07Audit(root)).toThrow(/ci\.yml/);
  });
});
