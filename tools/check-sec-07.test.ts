import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  auditComposeContent,
  auditDockerfileContent,
  auditWorkflowContent,
  runSec07Audit,
} from './check-sec-07.js';

describe('tools/check-sec-07 hardening verifier (SEC-07, MON-11)', () => {
  it('passes on the live repository files', () => {
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const result = runSec07Audit(rootDir);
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
    expect(auditComposeContent('docker-compose.yml', badCompose)).toHaveLength(2);
  });
});
