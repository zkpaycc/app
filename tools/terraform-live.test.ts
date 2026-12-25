import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TERRAFORM_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../scripts/terraform-live.sh',
);

const FAKE_GCLOUD = `#!/usr/bin/env bash
case "$*" in
  "config get-value project"*) echo "$LOGIN_PROJECT" ;;
  "storage buckets list --project=$LOGIN_PROJECT --filter=name~^zkpay-tfstate- --format=value(name,location)") printf "$STATE_BUCKETS" ;;
  "run worker-pools describe zkpay-monitor --project=acme-pay --region=europe-west1 --format=value(spec.template.spec.containers[0].image)"*)
    echo "\${RUNNING_IMAGE:-}" ;;
esac
`;

const FAKE_NPX = `#!/usr/bin/env bash
case "$*" in
  *"--profile zkpay auth whoami") echo "{\\"authSource\\":\\"$AUTH_SOURCE\\"}" ;;
esac
`;

const FAKE_TERRAFORM = `#!/usr/bin/env bash
shift
echo "$*" >>"$CALL_LOG"
echo "$CLOUDFLARE_API_TOKEN" >"$TOKEN_LOG"
`;

const SCOPES = [
  'account:read',
  'zone.read',
  'zone-settings.write',
  'config-settings.write',
  'dns.write',
  'zone-waf.write',
  'zone-transform-rules.write',
  'sanitize.write',
  'ssl-and-certificates.write',
  'pages:write',
  'workers_scripts:write',
  'dynamic-redirect.write',
  'email-routing-address.write',
  'email-routing-rule.write',
  'email-sending.write',
];

/** Terraform lets the last value win, so the login has to come after live.tfvars. */
function planWith(tag: string): string {
  return `plan -var-file=live.tfvars -var=project_id=acme-pay -var=region=europe-west1 -var=bootstrap_app_image_tag=${tag}`;
}

describe('scripts/terraform-live.sh', () => {
  let dir: string;
  let callLog: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'zkpay-terraform-'));
    callLog = path.join(dir, 'calls.log');
    writeFileSync(path.join(dir, 'application_default_credentials.json'), '{}');
    saveLogin({});
    for (const [name, body] of [
      ['gcloud', FAKE_GCLOUD],
      ['npx', FAKE_NPX],
      ['terraform', FAKE_TERRAFORM],
    ] as const) {
      writeFileSync(path.join(dir, name), body);
      chmodSync(path.join(dir, name), 0o755);
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true });
  });

  function saveLogin(login: {
    readonly minutesLeft?: number;
    readonly scopes?: readonly string[];
  }): void {
    writeFileSync(
      path.join(dir, 'login.json'),
      JSON.stringify({
        oauth_token: 'login-token',
        expiration_time: new Date(Date.now() + (login.minutesLeft ?? 60) * 60_000).toISOString(),
        scopes: login.scopes ?? SCOPES,
      }),
    );
  }

  function tokenGivenToTerraform(): string {
    return readFileSync(path.join(dir, 'token.log'), 'utf8').trim();
  }

  function run(env: Readonly<Record<string, string>> = {}): {
    readonly status: number | null;
    readonly output: string;
    readonly calls: readonly string[];
  } {
    const { status, stdout, stderr } = spawnSync('bash', [TERRAFORM_SCRIPT, 'plan'], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env['PATH'] ?? ''}`,
        CLOUDSDK_CONFIG: dir,
        AUTH_SOURCE: `OAuth token from ${path.join(dir, 'login.json')}`,
        RUNNING_IMAGE: 'registry.test/zkpay-app:v2.0.1-live',
        LOGIN_PROJECT: 'acme-pay',
        STATE_BUCKETS: 'zkpay-tfstate-acme\\tEUROPE-WEST1\\n',
        CALL_LOG: callLog,
        TOKEN_LOG: path.join(dir, 'token.log'),
        ...env,
      },
    });
    const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n') : [];
    return { status, output: stdout + stderr, calls };
  }

  it('plans with the release that runs now, over any tag in live.tfvars', () => {
    const { status, calls } = run();

    expect(status).toBe(0);
    expect(calls.at(-1)).toBe(planWith('v2.0.1-live'));
  });

  it('takes the project, region and state bucket from the Google login', () => {
    const { calls } = run();

    expect(calls[0]).toBe('init -input=false -reconfigure -backend-config=bucket=zkpay-tfstate-acme');
    expect(calls[1]).toBe(planWith('v2.0.1-live'));
  });

  it.each([
    ['no project', 'has no project', { LOGIN_PROJECT: '' }],
    ['a project without a state bucket', 'Expected one zkpay-tfstate-*', { STATE_BUCKETS: '' }],
    [
      'a project with two state buckets',
      'Expected one zkpay-tfstate-*',
      { STATE_BUCKETS: 'zkpay-tfstate-a\\tUS-EAST1\\nzkpay-tfstate-b\\tUS-EAST1\\n' },
    ],
  ])('stops before Terraform when the Google login has %s', (_case, message, env) => {
    const { status, output, calls } = run({ TF_VAR_bootstrap_app_image_tag: 'v2.0.1', ...env });

    expect(status).toBe(1);
    expect(output).toContain(message);
    expect(calls).toEqual([]);
  });

  it('keeps a tag set in the environment', () => {
    const { calls } = run({ TF_VAR_bootstrap_app_image_tag: 'v2.0.0-chosen' });

    expect(calls.at(-1)).toBe(planWith('v2.0.0-chosen'));
  });

  it.each(['', 'registry.test/zkpay-app@sha256:abc', 'registry.test:5000/zkpay-app'])(
    'stops before Terraform when the running image is "%s"',
    (image) => {
      const { status, output, calls } = run({ RUNNING_IMAGE: image });

      expect(status).toBe(1);
      expect(output).toContain('TF_VAR_bootstrap_app_image_tag');
      expect(calls).toEqual([]);
    },
  );

  it('gives Terraform the token of the cf login without printing it', () => {
    const { status, output } = run();

    expect(status).toBe(0);
    expect(tokenGivenToTerraform()).toBe('login-token');
    expect(output).not.toContain('login-token');
  });

  it('prefers a token from the environment over the cf login', () => {
    run({ CLOUDFLARE_API_TOKEN: 'env-token', AUTH_SOURCE: '' });

    expect(tokenGivenToTerraform()).toBe('env-token');
  });

  it('stops before Terraform and shows the login command when cf is not logged in', () => {
    const { status, output, calls } = run({ AUTH_SOURCE: '' });

    expect(status).toBe(1);
    expect(output).toContain('auth create zkpay --scopes');
    expect(calls).toEqual([]);
  });

  it('stops before Terraform and shows the login command when the login file is not readable JSON', () => {
    writeFileSync(path.join(dir, 'login.json'), 'encrypted');

    const { status, output, calls } = run();

    expect(status).toBe(1);
    expect(output).toContain('auth create zkpay --scopes');
    expect(calls).toEqual([]);
  });

  it('stops before Terraform when the login could expire during an apply', () => {
    saveLogin({ minutesLeft: 19 });

    const { status, output, calls } = run();

    expect(status).toBe(1);
    expect(output).toContain('auth create zkpay --scopes');
    expect(calls).toEqual([]);
  });

  it.each(SCOPES)('stops before Terraform when the login lacks %s', (missing) => {
    saveLogin({ scopes: SCOPES.filter((scope) => scope !== missing) });

    const { status, output, calls } = run();

    expect(status).toBe(1);
    expect(output).toContain(`lacks: ${missing}`);
    expect(calls).toEqual([]);
  });
});
