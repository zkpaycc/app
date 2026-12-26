import { findMatches, listFiles, report, type Violation } from './repo.ts';

interface Rule {
  readonly files: readonly string[];
  readonly pattern: RegExp;
  readonly message: string;
}

export const RULES: readonly Rule[] = [
  {
    files: ['terraform/modules/cloudflare-edge/*.tf'],
    pattern: /\bgoogle_\w+/g,
    message: 'this module also has to work with a backend in another cloud',
  },
  {
    files: ['terraform/*.tf'],
    pattern: /\bgoogle_iam_workload_identity_pool\w*/g,
    message: 'GitHub gets no login to Google Cloud',
  },
  {
    files: ['terraform/*.tf', ':!terraform/modules/gcp/cloudbuild'],
    pattern: /\broles\/(?:run\.(?!invoker\b)\w+|iam\.serviceAccountUser)\b/g,
    message: 'only Cloud Build can deploy, after a person has approved it',
  },
  {
    files: ['terraform/*.tf'],
    pattern: /\bpassword(?:_wo)?(?= *= *")/g,
    message: 'everybody can read a password that is written here',
  },
  {
    files: ['terraform/*.tf'],
    pattern:
      /^resource "google_monitoring_alert_policy" "(\w+)"(?=(?:(?!^\}).)*\[page\])(?!(?:(?!^\}).)*Runbook: )/gms,
    message: 'an alert that wakes somebody has to link its runbook',
  },
];

/** What neither `terraform validate` nor the tests in `terraform/live/tests` can see. */
export function findWeakInfrastructure(rootDir: string): Violation[] {
  return RULES.flatMap(({ files, pattern, message }) =>
    findMatches(rootDir, listFiles(rootDir, ...files), pattern).map(({ file, line, found }) => ({
      file,
      line,
      message: `"${found}": ${message}`,
    })),
  );
}

if (import.meta.main) {
  report(findWeakInfrastructure(process.cwd()), 'the Terraform files hold no password and no login for GitHub');
}
