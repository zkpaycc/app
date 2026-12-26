import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OpenApiBreakingChange {
  readonly path: string;
  readonly reason: string;
}

type JsonObject = Readonly<Record<string, unknown>>;

export function checkOpenApiCompat(before: JsonObject, after: JsonObject): OpenApiBreakingChange[] {
  const schemasOf = (document: JsonObject): JsonObject =>
    objectAt(objectAt(document, 'components'), 'schemas');
  return [
    ...compareEntries('paths', objectAt(before, 'paths'), objectAt(after, 'paths'), listRemoved),
    ...listRemoved('webhooks', objectAt(before, 'webhooks'), objectAt(after, 'webhooks')),
    ...compareEntries('components.schemas', schemasOf(before), schemasOf(after), compareSchemas),
  ];
}

type Compare = (path: string, before: JsonObject, after: JsonObject) => OpenApiBreakingChange[];

function listRemoved(path: string, before: JsonObject, after: JsonObject): OpenApiBreakingChange[] {
  return Object.keys(before)
    .filter((name) => !(name in after))
    .map((name) => ({ path: `${path}.${name}`, reason: 'It was removed' }));
}

function compareEntries(
  path: string,
  before: JsonObject,
  after: JsonObject,
  compare: Compare,
): OpenApiBreakingChange[] {
  const kept = Object.keys(before).filter((name) => name in after);
  return [
    ...listRemoved(path, before, after),
    ...kept.flatMap((name) =>
      compare(`${path}.${name}`, objectAt(before, name), objectAt(after, name)),
    ),
  ];
}

const compareSchemas: Compare = (path, before, after) =>
  compareEntries(
    `${path}.properties`,
    objectAt(before, 'properties'),
    objectAt(after, 'properties'),
    compareProperties,
  );

const compareProperties: Compare = (path, before, after) => {
  const [oldType, newType] = [typesOf(before), typesOf(after)];
  const knownNow = listAt(after, 'x-known-values');
  return [
    ...(oldType === '' || oldType === newType
      ? []
      : [{ path, reason: `Its type changed from ${oldType} to ${newType}` }]),
    ...listAt(before, 'x-known-values')
      .filter((value) => !knownNow.includes(value))
      .map((value) => ({
        path: `${path}.x-known-values`,
        reason: `The value "${value}" was removed`,
      })),
  ];
};

function typesOf({ type }: JsonObject): string {
  return (Array.isArray(type) ? type : [type ?? '']).map(String).sort().join(' or ');
}

function objectAt(parent: JsonObject, name: string): JsonObject {
  const value = parent[name];
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function listAt(parent: JsonObject, name: string): string[] {
  const value = parent[name];
  return Array.isArray(value) ? value.map(String) : [];
}

function runCli(): void {
  const [before, after] = process.argv.slice(2);
  if (before === undefined || after === undefined) {
    process.stderr.write('Usage: node compat.js <before.json> <after.json>\n');
    process.exit(1);
  }
  const readDocument = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as JsonObject;
  const violations = checkOpenApiCompat(readDocument(before), readDocument(after));
  if (violations.length > 0) {
    for (const { path, reason } of violations) {
      process.stderr.write(`BREAKING [${path}]: ${reason}\n`);
    }
    process.exit(1);
  }
  process.stdout.write('OK: OpenAPI compatibility check passed (additive-only)\n');
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) runCli();
