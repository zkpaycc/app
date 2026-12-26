import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const DEPLOY_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../scripts/deploy-live.sh',
);
const TAG = 'v2.0.1-new';
const NEW_IMAGE = `registry.test/zkpay-app:${TAG}`;

/** Knows only the image path the real worker pool API answers; any other format prints nothing. */
const FAKE_GCLOUD = `#!/usr/bin/env bash
echo "$*" >>"$CALL_LOG"
if [ -n "\${FAIL_ON:-}" ] && grep -qE "$FAIL_ON" <<<"$*"; then exit 1; fi
case "$*" in
  "auth list"*) echo "operator@zkpay.test" ;;
  "config get-value project"*) echo "acme-pay" ;;
  "storage buckets list --project=acme-pay --filter=name~^zkpay-tfstate- --format=value(name,location)") printf 'zkpay-tfstate-acme\\tEUROPE-WEST1\\n' ;;
  "run services describe zkpay-api --project=acme-pay --region=europe-west1 --format=json") echo "$API_SERVICE_JSON" ;;
  "run worker-pools describe "*"value(spec.template.spec.containers[0].image)"*)
    [ "$4" = "\${POOL_WITHOUT_IMAGE:-}" ] || echo "$4-previous" ;;
esac
`;

const FAKE_CURL = `#!/usr/bin/env bash
case "$*" in
  *" https://api.acme.test/readyz") echo '{"version":"${TAG}"}' ;;
  *) echo 'x-zkpay-registry-sha256: abc' ;;
esac
`;

describe('scripts/deploy-live.sh', () => {
  let dir: string;
  let callLog: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'zkpay-deploy-'));
    callLog = path.join(dir, 'calls.log');
    for (const [name, body] of [
      ['gcloud', FAKE_GCLOUD],
      ['curl', FAKE_CURL],
    ] as const) {
      writeFileSync(path.join(dir, name), body);
      chmodSync(path.join(dir, name), 0o755);
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true });
  });

  function deploy(
    args: readonly string[],
    env: Readonly<Record<string, string>> = {},
  ): { readonly status: number | null; readonly stderr: string; readonly changes: readonly string[] } {
    const { status, stderr } = spawnSync('bash', [DEPLOY_SCRIPT, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env['PATH'] ?? ''}`,
        CLOUDSDK_CONFIG: dir,
        LIVE_AR_REPO: 'registry.test',
        API_SERVICE_JSON: apiService('https://api.acme.test'),
        CALL_LOG: callLog,
        ...env,
      },
    });
    const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n') : [];
    return { status, stderr, changes: calls.filter(isChange).map(describeChange) };
  }

  it('migrates, updates both pools, checks readiness, and only then updates the api', () => {
    const { status, changes } = deploy([TAG]);

    expect(status).toBe(0);
    expect(changes).toEqual([
      `update zkpay-migrate ${NEW_IMAGE}`,
      'execute zkpay-migrate',
      `update zkpay-monitor ${NEW_IMAGE}`,
      `update zkpay-worker ${NEW_IMAGE}`,
      `update zkpay-check-readiness ${NEW_IMAGE}`,
      'execute zkpay-check-readiness',
      `update zkpay-api ${NEW_IMAGE}`,
    ]);
  });

  it('skips migrations in rollback mode', () => {
    const { status, changes } = deploy(['--rollback', TAG]);

    expect(status).toBe(0);
    expect(changes.filter((change) => change.includes('migrate'))).toEqual([]);
  });

  it.each([
    ['the readiness check fails', 'jobs execute zkpay-check-readiness'],
    ['the readiness job cannot be updated', 'jobs update zkpay-check-readiness'],
    ['the second pool cannot be updated', `update zkpay-worker .*${TAG}`],
  ])('puts both pools back and leaves the api alone when %s', (_case, failOn) => {
    const { status, changes } = deploy([TAG], { FAIL_ON: failOn });

    expect(status).toBe(1);
    expect(changes.slice(-2)).toEqual([
      'update zkpay-monitor zkpay-monitor-previous',
      'update zkpay-worker zkpay-worker-previous',
    ]);
    expect(changes.join()).not.toContain('zkpay-api');
  });

  it('leaves the pools on the new image when the api cannot be updated', () => {
    const { status, changes } = deploy([TAG], { FAIL_ON: 'services update zkpay-api' });

    expect(status).toBe(1);
    expect(changes.at(-1)).toBe(`update zkpay-api ${NEW_IMAGE}`);
    expect(changes.join()).not.toContain('previous');
  });

  it('reports a pool it could not roll back and still rolls back the other', () => {
    const { status, stderr, changes } = deploy([TAG], {
      FAIL_ON: 'jobs execute zkpay-check-readiness|zkpay-monitor-previous',
    });

    expect(status).toBe(1);
    expect(stderr).toContain('Rollback of zkpay-monitor to zkpay-monitor-previous failed');
    expect(changes.at(-1)).toBe('update zkpay-worker zkpay-worker-previous');
  });

  it.each(['zkpay-monitor', 'zkpay-worker'])(
    'changes nothing when the running image of %s is unknown',
    (pool) => {
      const { status, changes } = deploy([TAG], { POOL_WITHOUT_IMAGE: pool });

      expect(status).toBe(1);
      expect(changes).toEqual([]);
    },
  );

  it('changes nothing when the public API host is unknown', () => {
    expect(deploy([TAG], { API_SERVICE_JSON: '{}' })).toMatchObject({ status: 1, changes: [] });
  });

  it('reads the image from the registry of the logged-in project and region', () => {
    deploy([TAG], { LIVE_AR_REPO: '' });

    expect(readFileSync(callLog, 'utf8')).toContain(
      `images describe europe-west1-docker.pkg.dev/acme-pay/zkpay-backend/zkpay-app:${TAG} --project=acme-pay`,
    );
  });

  it.each(['', 'latest', 'zkpay-app@sha256:abc'])('refuses the mutable or empty tag "%s"', (tag) => {
    expect(deploy([tag])).toMatchObject({ status: 2, changes: [] });
  });
});

function apiService(issuer: string): string {
  const env = [{ name: 'JWT_ISSUER', value: issuer }];
  return JSON.stringify({ spec: { template: { spec: { containers: [{ env }] } } } });
}

function isChange(call: string): boolean {
  return /^run \S+ (update|execute) /.test(call);
}

function describeChange(call: string): string {
  const [, , verb, name] = call.split(' ');
  const image = /--image=(\S+)/.exec(call)?.[1];
  return [verb, name, image].filter((part) => part !== undefined).join(' ');
}
