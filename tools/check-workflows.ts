import { findMatches, listFiles, report, type Violation } from './repo.ts';

const CI = '.github/workflows/ci.yml';
const AUDIT = 'pnpm audit --prod --audit-level=high';

export function findWeakWorkflows(rootDir: string): Violation[] {
  const workflows = listFiles(rootDir, '.github/*.yml');
  const actions = findMatches(rootDir, workflows, /^ *(?:- )?uses: *([^\s#]+)/gm);
  const logins = findMatches(rootDir, workflows, /\bsecrets\.\w+|\bid-token: *write\b/g);
  const audits = findMatches(rootDir, listFiles(rootDir, CI), new RegExp(`^ *(?:- )?run: ${AUDIT}$`, 'gm'));

  return [
    ...actions
      .filter(({ found }) => !found.startsWith('./') && !/^[^@]+@v\d+\.\d+\.\d+$/.test(found))
      .map(({ file, line, found }) => ({
        file,
        line,
        message: `"${found}" needs an exact version, such as @v1.2.3`,
      })),
    ...logins.map(({ file, line, found }) => ({
      file,
      line,
      message: `"${found}" lets GitHub log in somewhere. A person deploys, not a workflow`,
    })),
    ...(audits.length > 0 ? [] : [{ file: CI, message: `has to run "${AUDIT}"` }]),
  ];
}

if (import.meta.main) {
  report(findWeakWorkflows(process.cwd()), 'the workflows pin their actions, can log in nowhere and audit the packages');
}
