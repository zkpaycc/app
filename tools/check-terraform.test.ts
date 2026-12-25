import { describe, expect, it } from 'vitest';
import { RULES, findWeakInfrastructure } from './check-terraform.ts';
import { listFiles } from './repo.ts';
import { THIS_REPO, repoWith } from './test-repo.ts';

const alert = (name: string, text: string): string =>
  `resource "google_monitoring_alert_policy" "${name}" {\n  display_name = "${text}"\n}\n`;

describe('the check of the Terraform files', () => {
  it('passes on this repo', () => {
    expect(findWeakInfrastructure(THIS_REPO)).toEqual([]);
  });

  it.each(RULES)('has files to look at for "$message"', ({ files }) => {
    expect(listFiles(THIS_REPO, ...files)).not.toEqual([]);
  });

  it.each([
    [
      'a Cloudflare module that needs Google Cloud',
      'terraform/modules/cloudflare-edge/main.tf',
      'data "google_project" "this" {}',
    ],
    [
      'a login for GitHub to Google Cloud',
      'terraform/bootstrap/main.tf',
      'resource "google_iam_workload_identity_pool" "github" {}',
    ],
    ['a second identity that can deploy', 'terraform/live/identities.tf', '  role = "roles/run.admin"'],
    [
      'a second identity that can run as others',
      'terraform/modules/gcp/compute/main.tf',
      '  role = "roles/iam.serviceAccountUser"',
    ],
    ['a password', 'terraform/modules/gcp/data/main.tf', '  password = "first"'],
    ['a password for one apply', 'terraform/modules/gcp/data/main.tf', '  password_wo = "first"'],
    [
      'an alert that wakes somebody without telling them what to do',
      'terraform/modules/gcp/observability/main.tf',
      alert('api_down', '[page] The API is down').trimEnd(),
    ],
  ])('refuses %s', (_case, file, content) => {
    expect(findWeakInfrastructure(repoWith({ [file]: `\n${content}\n` }))).toEqual([
      { file, line: 2, message: expect.any(String) as string },
    ]);
  });

  it.each([
    ['Cloud Build deploy', 'terraform/modules/gcp/cloudbuild/main.tf', '  role = "roles/run.developer"'],
    ['the public call the api', 'terraform/modules/gcp/compute/main.tf', '  role = "roles/run.invoker"'],
    ['a random password', 'terraform/modules/gcp/data/main.tf', '  password_wo = ephemeral.random_password.first'],
    [
      'an alert name its runbook',
      'terraform/modules/gcp/observability/main.tf',
      alert('api_down', '[page] The API is down. Runbook: https://docs.example/api.md'),
    ],
    [
      'an alert that can wait have no runbook',
      'terraform/modules/gcp/observability/main.tf',
      alert('deadlocks', '[ticket] Deadlocks') + alert('api_down', '[page] Down. Runbook: https://docs.example'),
    ],
  ])('lets %s', (_case, file, content) => {
    expect(findWeakInfrastructure(repoWith({ [file]: content }))).toEqual([]);
  });

  it('judges each alert by its own text', () => {
    const file = 'terraform/modules/gcp/observability/main.tf';
    const content =
      alert('first', '[page] One') + alert('second', '[page] Two. Runbook: https://docs.example') + alert('third', '[page] Three');

    expect(findWeakInfrastructure(repoWith({ [file]: content })).map(({ line }) => line)).toEqual([1, 7]);
  });
});
