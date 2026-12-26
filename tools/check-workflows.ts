import fs from 'node:fs';
import path from 'node:path';
import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  type Document,
} from 'yaml';
import { listFiles, report, type Violation } from './repo.ts';

const CI = '.github/workflows/ci.yml';
const AUDIT = 'pnpm audit --prod --audit-level=high';
const LOGIN_MESSAGE = 'lets GitHub log in somewhere. A person deploys, not a workflow';
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;
const SECRETS_CONTEXT = /(?<![.\w-])secrets(?![\w-])/i;

function violation(file: string, line: number | undefined, message: string): Violation {
  return line === undefined ? { file, message } : { file, line, message };
}

function lineOf(node: unknown, lineCounter: LineCounter): number | undefined {
  if (node !== null && typeof node === 'object' && 'range' in node && Array.isArray(node.range)) {
    const start: unknown = node.range[0];
    if (typeof start === 'number') return lineCounter.linePos(start).line;
  }
  return undefined;
}

function resolveNode(node: unknown, doc: Document.Parsed, seen = new Set<unknown>()): unknown {
  let current = node;
  while (isAlias(current) && !seen.has(current)) {
    seen.add(current);
    current = current.resolve(doc);
  }
  return current;
}

function scalarText(node: unknown, doc: Document.Parsed): string | undefined {
  const resolved = resolveNode(node, doc);
  if (!isScalar(resolved)) return undefined;
  const { value } = resolved;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function expressionUsesSecrets(expr: string): boolean {
  const withoutStrings = expr.replace(/'(?:''|[^'])*'/g, "''");
  return SECRETS_CONTEXT.test(withoutStrings);
}

function checkExpressionText(
  file: string,
  line: number | undefined,
  text: string,
  implicitExpression: boolean,
  violations: Violation[],
): void {
  let matchedExplicit = false;
  for (const match of text.matchAll(EXPRESSION)) {
    matchedExplicit = true;
    const expr = match[1] ?? '';
    if (expressionUsesSecrets(expr)) {
      violations.push(violation(file, line, `"${match[0]}" ${LOGIN_MESSAGE}`));
    }
  }
  if (implicitExpression && !matchedExplicit && expressionUsesSecrets(text)) {
    violations.push(violation(file, line, `"${text.trim()}" ${LOGIN_MESSAGE}`));
  }
}

function checkPermissions(
  file: string,
  valueNode: unknown,
  fallbackLine: number | undefined,
  doc: Document.Parsed,
  lineCounter: LineCounter,
  violations: Violation[],
): void {
  const resolved = resolveNode(valueNode, doc);
  if (isScalar(resolved)) {
    const level = scalarText(resolved, doc) ?? '';
    if (level.toLowerCase() !== 'read-all') {
      violations.push(
        violation(file, lineOf(valueNode, lineCounter) ?? fallbackLine, `"permissions: ${level}" ${LOGIN_MESSAGE}`),
      );
    }
    return;
  }
  if (!isMap(resolved)) return;
  for (const item of resolved.items) {
    if (!isPair(item)) continue;
    const scope = scalarText(item.key, doc);
    if (scope?.toLowerCase() !== 'id-token') continue;
    const level = scalarText(item.value, doc) ?? '';
    if (level.toLowerCase() !== 'none') {
      violations.push(
        violation(
          file,
          lineOf(item.value, lineCounter) ?? lineOf(item.key, lineCounter) ?? fallbackLine,
          `"id-token: ${level}" ${LOGIN_MESSAGE}`,
        ),
      );
    }
  }
}

function hasAuditStep(doc: Document.Parsed): boolean {
  const root = resolveNode(doc.contents, doc);
  if (!isMap(root)) return false;
  const jobs = resolveNode(root.get('jobs', true), doc);
  if (!isMap(jobs)) return false;
  for (const jobPair of jobs.items) {
    if (!isPair(jobPair)) continue;
    const job = resolveNode(jobPair.value, doc);
    if (!isMap(job)) continue;
    const steps = resolveNode(job.get('steps', true), doc);
    if (!isSeq(steps)) continue;
    for (const stepNode of steps.items) {
      const step = resolveNode(stepNode, doc);
      if (!isMap(step)) continue;
      const run = scalarText(step.get('run', true), doc);
      if (run !== undefined && run.trim() === AUDIT) return true;
    }
  }
  return false;
}

function walkNode(
  file: string,
  node: unknown,
  doc: Document.Parsed,
  lineCounter: LineCounter,
  pathKeys: readonly string[],
  ancestors: ReadonlySet<unknown>,
  violations: Violation[],
): void {
  const resolved = resolveNode(node, doc);
  if (resolved === null || resolved === undefined || ancestors.has(resolved)) return;

  if (isScalar(resolved)) {
    if (typeof resolved.value === 'string') {
      checkExpressionText(file, lineOf(node, lineCounter), resolved.value, false, violations);
    }
    return;
  }

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(resolved);

  if (isSeq(resolved)) {
    for (const item of resolved.items) {
      walkNode(file, item, doc, lineCounter, pathKeys, nextAncestors, violations);
    }
    return;
  }

  if (!isMap(resolved)) return;

  for (const item of resolved.items) {
    if (!isPair(item)) continue;
    const key = scalarText(item.key, doc);
    const keyLine = lineOf(item.key, lineCounter);
    const valueLine = lineOf(item.value, lineCounter) ?? keyLine;

    if (typeof key === 'string') {
      checkExpressionText(file, keyLine, key, false, violations);
    }

    const lowerKey = key?.toLowerCase();
    if (lowerKey === 'uses') {
      const action = scalarText(item.value, doc);
      if (action !== undefined && !action.startsWith('./') && !/^[^@]+@v\d+\.\d+\.\d+$/.test(action)) {
        violations.push(violation(file, valueLine, `"${action}" needs an exact version, such as @v1.2.3`));
      }
    } else if (lowerKey === 'permissions') {
      checkPermissions(file, item.value, keyLine, doc, lineCounter, violations);
    } else if (lowerKey === 'secrets') {
      const secretVal = scalarText(item.value, doc);
      const isJobOrCallSecrets =
        (pathKeys.length === 2 && pathKeys[0] === 'jobs') ||
        (pathKeys.length === 2 && pathKeys[0] === 'on' && pathKeys[1] === 'workflow_call');
      if (secretVal?.toLowerCase() === 'inherit' || isJobOrCallSecrets) {
        violations.push(
          violation(file, valueLine, `"secrets${secretVal ? `: ${secretVal}` : ''}" ${LOGIN_MESSAGE}`),
        );
      }
    } else if (lowerKey === 'if') {
      const expr = scalarText(item.value, doc);
      if (expr !== undefined) {
        checkExpressionText(file, valueLine, expr, true, violations);
        continue;
      }
    }

    const nextPath = key === undefined ? pathKeys : [...pathKeys, key];
    walkNode(file, item.value, doc, lineCounter, nextPath, nextAncestors, violations);
  }
}

function checkWorkflowFile(rootDir: string, file: string): { violations: Violation[]; hasAudit: boolean } {
  const content = fs.readFileSync(path.join(rootDir, file), 'utf8');
  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter, merge: true });
  const violations: Violation[] = [];

  for (const error of doc.errors) {
    violations.push(violation(file, error.linePos?.[0]?.line, `invalid YAML: ${error.message}`));
  }
  if (doc.errors.length > 0) return { violations, hasAudit: false };

  walkNode(file, doc.contents, doc, lineCounter, [], new Set(), violations);
  return { violations, hasAudit: file === CI && hasAuditStep(doc) };
}

export function findWeakWorkflows(rootDir: string): Violation[] {
  const workflows = listFiles(rootDir, '.github/*.yml', '.github/*.yaml');
  const violations: Violation[] = [];
  let audited = false;

  for (const file of workflows) {
    const result = checkWorkflowFile(rootDir, file);
    violations.push(...result.violations);
    if (result.hasAudit) audited = true;
  }

  if (!audited) {
    violations.push({ file: CI, message: `has to run "${AUDIT}"` });
  }
  return violations;
}

if (import.meta.main) {
  report(findWeakWorkflows(process.cwd()), 'the workflows pin their actions, can log in nowhere and audit the packages');
}
