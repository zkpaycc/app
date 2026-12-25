import { findMatches, listFiles, report, type Match, type Violation } from './repo.ts';

const DOCKERFILE = 'Dockerfile';
const RUNTIME = /^gcr\.io\/distroless\/nodejs\d+-debian\d+:nonroot$/;

const NAMES: readonly { readonly files: string; readonly pattern: RegExp }[] = [
  { files: DOCKERFILE, pattern: /^(?:FROM |# syntax=)(\S+)/gm },
  { files: '*.yml', pattern: /^ *image: ['"]?([^\s'"]+)/gm },
  { files: 'terraform/*.tf', pattern: /\bapp_image *= *"([^"]+)"/g },
  { files: 'terraform/*.tf', pattern: /^variable "\w+_image" \{[^}]*\bdefault *= *"([^"]+)"/gm },
];

function isPinned(image: string): boolean {
  const [, tag] = /^[^@]+:([^/:@]+)$/.exec(image) ?? [];
  return tag !== undefined && tag !== 'latest';
}

function refuse(matches: readonly Match[], explain: (found: string) => string): Violation[] {
  return matches.map(({ file, line, found }) => ({ file, line, message: explain(found) }));
}

/** A stage can also start from an earlier stage of the same file, which is no image. */
function isStageName(rootDir: string): (name: string) => boolean {
  const names = findMatches(rootDir, listFiles(rootDir, DOCKERFILE), /^FROM \S+ AS (\S+)/gm);
  return (name) => names.some(({ found }) => found === name);
}

export function listImages(rootDir: string): Match[] {
  const isStage = isStageName(rootDir);
  return NAMES.flatMap(({ files, pattern }) =>
    findMatches(rootDir, listFiles(rootDir, files), pattern),
  ).filter(({ found }) => !isStage(found));
}

function findWeakStages(rootDir: string): Violation[] {
  const dockerfile = listFiles(rootDir, DOCKERFILE);
  const isStage = isStageName(rootDir);
  const stages = findMatches(rootDir, dockerfile, /^FROM (\S+)/gm);
  const shipped = stages.filter(
    ({ found }, index) => index === stages.length - 1 || (index > 0 && !isStage(found)),
  );
  return [
    ...refuse(
      shipped.filter(({ found }) => !RUNTIME.test(found)),
      (image) => `ships "${image}". What we ship starts from distroless Node, which has no shell and no root`,
    ),
    ...refuse(
      findMatches(rootDir, dockerfile, /^USER (?!nonroot$)(.+)$/gm),
      (user) => `runs as "${user}" instead of nonroot`,
    ),
    ...refuse(
      findMatches(rootDir, dockerfile, /^RUN pnpm install\b(?!.* --frozen-lockfile\b).*$/gm),
      (command) => `"${command}" needs --frozen-lockfile, or it ships packages that no test has seen`,
    ),
  ];
}

export function findWeakImages(rootDir: string): Violation[] {
  const loose = listImages(rootDir).filter(({ found }) => !isPinned(found));
  return [
    ...refuse(loose, (image) => `"${image}" needs a version, such as postgres:18.6`),
    ...findWeakStages(rootDir),
  ];
}

if (import.meta.main) report(findWeakImages(process.cwd()), 'every image has a version, and we ship only Node and our code');
