import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Sec07AuditResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly checkedFiles: readonly string[];
}

const ACTION_USES_RE = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm;
const COMPOSE_IMAGE_RE = /^\s*image:\s*['"]?([^\s'"#]+)['"]?/gm;
const DOCKER_FROM_RE = /^\s*FROM\s+(?:--platform=\S+\s+)?([^\s]+)(?:\s+AS\s+(\S+))?/gim;
const DOCKER_SYNTAX_RE = /^#\s*syntax=([^\s]+)/m;
const EXACT_VERSION_TAG_RE = /@v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const SHA40_RE = /@[0-9a-f]{40}\b/i;
const DIGEST_RE = /@sha256:[0-9a-f]+/i;
const LATEST_TAG_RE = /(?:^|[:@])latest$/i;

export function auditWorkflowContent(relPath: string, content: string): string[] {
  const errors: string[] = [];

  for (const match of content.matchAll(ACTION_USES_RE)) {
    const ref = match[1];
    if (ref === undefined || ref.startsWith('./')) continue;
    if (SHA40_RE.test(ref)) {
      errors.push(`${relPath}: action "${ref}" must use an exact version tag (@vX.Y.Z), not a 40-char commit SHA (SEC-07)`);
    } else if (DIGEST_RE.test(ref)) {
      errors.push(`${relPath}: action "${ref}" must not pin @sha256 digests (SEC-07)`);
    } else if (LATEST_TAG_RE.test(ref) || /@(?:main|master)$/.test(ref)) {
      errors.push(`${relPath}: action "${ref}" must not track floating branch/latest tags (SEC-07)`);
    } else if (!EXACT_VERSION_TAG_RE.test(ref)) {
      errors.push(`${relPath}: action "${ref}" must be pinned to an exact semver tag @vX.Y.Z (SEC-07)`);
    }
  }

  for (const match of content.matchAll(COMPOSE_IMAGE_RE)) {
    const img = match[1];
    if (img === undefined) continue;
    if (DIGEST_RE.test(img) || LATEST_TAG_RE.test(img)) {
      errors.push(`${relPath}: container image "${img}" must use an explicit version tag (no :latest or @sha256:, SEC-07)`);
    }
  }

  return errors;
}

export function auditDockerfileContent(relPath: string, content: string): string[] {
  const errors: string[] = [];

  const syntaxMatch = DOCKER_SYNTAX_RE.exec(content);
  if (syntaxMatch?.[1] !== undefined) {
    if (DIGEST_RE.test(syntaxMatch[1]) || LATEST_TAG_RE.test(syntaxMatch[1])) {
      errors.push(`${relPath}: syntax directive "${syntaxMatch[1]}" must use an explicit version tag`);
    }
  }

  const fromStages: Array<{ readonly image: string; readonly stage: string | undefined }> = [];
  for (const match of content.matchAll(DOCKER_FROM_RE)) {
    const image = match[1];
    if (image === undefined) continue;
    fromStages.push({ image, stage: match[2] });
    if (DIGEST_RE.test(image) || LATEST_TAG_RE.test(image)) {
      errors.push(`${relPath}: FROM image "${image}" must use an explicit version tag (no :latest or @sha256:, SEC-07)`);
    }
    if (!image.includes(':')) {
      errors.push(`${relPath}: FROM image "${image}" is missing an explicit version tag (SEC-07)`);
    }
  }

  if (fromStages.length < 2) {
    errors.push(`${relPath}: must be a multi-stage build (SEC-07)`);
  }

  const finalStage = fromStages[fromStages.length - 1];
  if (finalStage === undefined || !finalStage.image.includes('distroless/nodejs26')) {
    errors.push(`${relPath}: final runtime stage must use gcr.io/distroless/nodejs26-debian13:nonroot (SEC-07)`);
  }

  if (!/pnpm\b[^\n]*install[^\n]*--frozen-lockfile/.test(content)) {
    errors.push(`${relPath}: must install dependencies with pnpm --frozen-lockfile (SEC-07)`);
  }

  if (!/^\s*USER\s+nonroot\b/m.test(content)) {
    errors.push(`${relPath}: must run as non-root USER nonroot (SEC-07)`);
  }

  if (/^\s*HEALTHCHECK\b/m.test(content)) {
    errors.push(`${relPath}: must not define Docker HEALTHCHECK (Cloud Run probes own health, SEC-07)`);
  }

  if (!fromStages.some((s) => s.stage === 'monitor-selfhost')) {
    errors.push(`${relPath}: missing monitor-selfhost build stage (MON-11)`);
  }

  return errors;
}

export function auditComposeContent(relPath: string, content: string): string[] {
  const errors: string[] = [];
  for (const match of content.matchAll(COMPOSE_IMAGE_RE)) {
    const img = match[1];
    if (img === undefined) continue;
    if (DIGEST_RE.test(img) || LATEST_TAG_RE.test(img) || !img.includes(':')) {
      errors.push(`${relPath}: image "${img}" must use an explicit version tag (no :latest or @sha256:, SEC-07)`);
    }
  }
  return errors;
}

export function runSec07Audit(rootDir: string): Sec07AuditResult {
  const errors: string[] = [];
  const checkedFiles: string[] = [];

  const dockerfilePath = path.join(rootDir, 'Dockerfile');
  checkedFiles.push('Dockerfile');
  errors.push(...auditDockerfileContent('Dockerfile', fs.readFileSync(dockerfilePath, 'utf8')));

  const workflowsDir = path.join(rootDir, '.github', 'workflows');
  const workflowFiles = fs
    .readdirSync(workflowsDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .sort();

  for (const wf of workflowFiles) {
    const rel = path.join('.github', 'workflows', wf);
    checkedFiles.push(rel);
    const content = fs.readFileSync(path.join(workflowsDir, wf), 'utf8');
    errors.push(...auditWorkflowContent(rel, content));

    if (wf === 'ci.yml') {
      if (!content.includes('pnpm audit --prod --audit-level=high')) {
        errors.push(`${rel}: missing "pnpm audit --prod --audit-level=high" step (SEC-07)`);
      }
      if (!content.includes('pnpm check:sec-07')) {
        errors.push(`${rel}: missing "pnpm check:sec-07" step (SEC-07)`);
      }
    }

    if (/(?:AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|CLOUDFLARE_API_TOKEN)/.test(content)) {
      errors.push(`${rel}: workflows must not reference deprecated AWS keys or CLOUDFLARE_API_TOKEN (D-185)`);
    }

    if (wf === 'cd.yml') {
      if (!content.includes('google-github-actions/auth@')) {
        errors.push(`${rel}: CD must authenticate via google-github-actions/auth WIF (SEC-07)`);
      }
      if (!content.includes('workload_identity_provider:')) {
        errors.push(`${rel}: CD must configure workload_identity_provider (SEC-07)`);
      }
      if (/credentials_json\s*:/.test(content)) {
        errors.push(`${rel}: CD must never use static credentials_json keys (SEC-07)`);
      }
      if (/^ {2}(?:workflow_run|push)\s*:/m.test(content)) {
        errors.push(`${rel}: CD must require manual workflow_dispatch (no auto-deploy on push/workflow_run, SEC-07)`);
      }
      if (/gcloud\s+run\b/.test(content)) {
        errors.push(`${rel}: GitHub Actions must only build/push images and never deploy directly to Cloud Run (D-185)`);
      }
    }

    if (wf === 'terraform.yml') {
      if (/terraform\s+apply\b/.test(content)) {
        errors.push(`${rel}: Terraform apply must run via local Google-2FA keyless gcloud session, never GitHub Actions (D-185)`);
      }
      if (/(?:GCP_TF_APPLY_SA|GCP_TF_PLAN_SA|GCP_PLAN_WIF_PROVIDER)/.test(content)) {
        errors.push(`${rel}: Terraform CI is read-only validate; must not reference removed remote WIF/SA variables (D-185)`);
      }
    }
  }

  for (const composeRel of ['docker-compose.yml', 'apps/monitor/docker-compose.selfhost.yml']) {
    const full = path.join(rootDir, composeRel);
    checkedFiles.push(composeRel);
    errors.push(...auditComposeContent(composeRel, fs.readFileSync(full, 'utf8')));
  }

  const renovateRel = 'renovate.json';
  checkedFiles.push(renovateRel);
  const renovate = JSON.parse(fs.readFileSync(path.join(rootDir, renovateRel), 'utf8')) as {
    readonly pinDigests?: boolean;
    readonly packageRules?: readonly { readonly pinDigests?: boolean }[];
  };
  const hasPinDigestsFalse =
    renovate.pinDigests === false ||
    (renovate.packageRules ?? []).some((rule) => rule.pinDigests === false);
  if (!hasPinDigestsFalse) {
    errors.push(`${renovateRel}: must set pinDigests: false so Renovate keeps exact version tags (SEC-07)`);
  }

  for (const selfhostRel of [
    'apps/monitor/.env.selfhost.example',
    'apps/monitor/rpc.selfhost.example.json',
    'apps/monitor/docker-compose.selfhost.yml',
  ]) {
    checkedFiles.push(selfhostRel);
    const content = fs.readFileSync(path.join(rootDir, selfhostRel), 'utf8');
    if (/zkpay\.cc/i.test(content)) {
      errors.push(`${selfhostRel}: self-host monitor config must not contain zkpay.cc hostnames (MON-11)`);
    }
    if (/(?:JWT_SECRET|IP_HASH_PEPPER|KMS_|LOCAL_EVM_PRIVATE_KEY|SIGNER_BACKEND|@app\/signing)/.test(content)) {
      errors.push(`${selfhostRel}: self-host monitor config must not reference zkpay secrets or signing (MON-11)`);
    }
  }

  return { ok: errors.length === 0, errors, checkedFiles };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = runSec07Audit(rootDir);
  if (!result.ok) {
    console.error(`FAIL SEC-07 hardening audit (${String(result.errors.length)} error(s)):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `OK: SEC-07 & MON-11 hardening audit passed across ${String(result.checkedFiles.length)} file(s)`,
    );
  }
}
