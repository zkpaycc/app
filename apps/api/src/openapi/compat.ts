import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OpenApiBreakingChange {
  readonly path: string;
  readonly reason: string;
}

type JsonObject = Readonly<Record<string, unknown>>;

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const SCHEMA_REF_PREFIX = '#/components/schemas/';

export function checkOpenApiCompat(before: JsonObject, after: JsonObject): OpenApiBreakingChange[] {
  const beforeSchemas = schemasOf(before);
  const afterSchemas = schemasOf(after);
  const afterUsage = classifySchemas(after);
  return [
    ...compareEntries('paths', objectAt(before, 'paths'), objectAt(after, 'paths'), comparePathItem),
    ...listRemoved('webhooks', objectAt(before, 'webhooks'), objectAt(after, 'webhooks')),
    ...compareEntries('components.schemas', beforeSchemas, afterSchemas, (path, prev, next) => {
      const name = path.slice('components.schemas.'.length);
      return compareSchemas(path, prev, next, afterUsage.get(name) ?? 'unknown');
    }),
  ];
}

type SchemaRole = 'request' | 'response' | 'both' | 'unknown';
type Compare = (path: string, before: JsonObject, after: JsonObject) => OpenApiBreakingChange[];

function schemasOf(document: JsonObject): JsonObject {
  return objectAt(objectAt(document, 'components'), 'schemas');
}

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

const comparePathItem: Compare = (path, before, after) => {
  const violations: OpenApiBreakingChange[] = [];
  for (const method of Object.keys(before).filter((key) => HTTP_METHODS.has(key))) {
    if (!(method in after)) {
      violations.push({ path: `${path}.${method}`, reason: 'It was removed' });
      continue;
    }
    const opPath = `${path}.${method}`;
    const prevOp = objectAt(before, method);
    const nextOp = objectAt(after, method);
    violations.push(...compareParameters(opPath, prevOp, nextOp));
    violations.push(
      ...listRemoved(`${opPath}.responses`, objectAt(prevOp, 'responses'), objectAt(nextOp, 'responses')),
    );
  }
  return violations;
};

function compareParameters(
  opPath: string,
  beforeOp: JsonObject,
  afterOp: JsonObject,
): OpenApiBreakingChange[] {
  const paramKey = (param: JsonObject): string => {
    const location = typeof param['in'] === 'string' ? param['in'] : '';
    const name = typeof param['name'] === 'string' ? param['name'] : '';
    return `${location}:${name}`;
  };
  const afterByKey = new Map(
    objectsAt(afterOp, 'parameters').map((param) => [paramKey(param), param]),
  );
  const violations: OpenApiBreakingChange[] = [];
  for (const prev of objectsAt(beforeOp, 'parameters')) {
    const key = paramKey(prev);
    const next = afterByKey.get(key);
    if (next === undefined) {
      violations.push({ path: `${opPath}.parameters.${key}`, reason: 'The parameter was removed' });
      continue;
    }
    if (prev['required'] !== true && next['required'] === true) {
      violations.push({
        path: `${opPath}.parameters.${key}`,
        reason: 'The parameter became required',
      });
    }
  }
  return violations;
}

function compareSchemas(
  path: string,
  before: JsonObject,
  after: JsonObject,
  role: SchemaRole,
): OpenApiBreakingChange[] {
  const violations: OpenApiBreakingChange[] = [];
  const prevRequired = new Set(listAt(before, 'required'));
  const nextRequired = new Set(listAt(after, 'required'));

  if (role === 'request') {
    for (const name of nextRequired) {
      if (!prevRequired.has(name)) {
        violations.push({
          path: `${path}.required.${name}`,
          reason: `The request property "${name}" became required`,
        });
      }
    }
  }
  if (role === 'response' || role === 'both') {
    for (const name of prevRequired) {
      if (!nextRequired.has(name)) {
        violations.push({
          path: `${path}.required.${name}`,
          reason: `The response property "${name}" is no longer required`,
        });
      }
    }
  }

  violations.push(
    ...compareEntries(
      `${path}.properties`,
      objectAt(before, 'properties'),
      objectAt(after, 'properties'),
      (propPath, prev, next) => compareProperties(propPath, prev, next, role),
    ),
  );
  return violations;
}

function compareProperties(
  path: string,
  before: JsonObject,
  after: JsonObject,
  role: SchemaRole,
): OpenApiBreakingChange[] {
  const prevTypes = typeSetOf(before);
  const nextTypes = typeSetOf(after);
  const [oldType, newType] = [formatTypes(prevTypes), formatTypes(nextTypes)];
  const knownNow = listAt(after, 'x-known-values');
  const enumNow = listAt(after, 'enum');
  const violations: OpenApiBreakingChange[] = [];

  if (oldType !== '' && oldType !== newType) {
    violations.push({ path, reason: `Its type changed from ${oldType} to ${newType}` });
  }
  if (
    (role === 'response' || role === 'both') &&
    !prevTypes.has('null') &&
    nextTypes.has('null')
  ) {
    violations.push({ path, reason: 'The response property became nullable' });
  }
  for (const value of listAt(before, 'x-known-values')) {
    if (!knownNow.includes(value)) {
      violations.push({
        path: `${path}.x-known-values`,
        reason: `The value "${value}" was removed`,
      });
    }
  }
  for (const value of listAt(before, 'enum')) {
    if (!enumNow.includes(value)) {
      violations.push({
        path: `${path}.enum`,
        reason: `The enum value "${value}" was removed`,
      });
    }
  }
  return violations;
}

function classifySchemas(document: JsonObject): Map<string, SchemaRole> {
  const schemas = schemasOf(document);
  const roles = new Map<string, SchemaRole>();
  const mark = (name: string, role: 'request' | 'response'): void => {
    const prev = roles.get(name);
    if (prev === role || prev === 'both') return;
    roles.set(name, prev === undefined ? role : 'both');
    const schema = objectAt(schemas, name);
    for (const ref of collectRefs(schema)) mark(ref, role);
  };

  for (const section of [objectAt(document, 'paths'), objectAt(document, 'webhooks')]) {
    for (const pathItem of Object.values(section)) {
      if (typeof pathItem !== 'object' || pathItem === null || Array.isArray(pathItem)) continue;
      for (const [method, operation] of Object.entries(pathItem as JsonObject)) {
        if (!HTTP_METHODS.has(method)) continue;
        const op = objectAt(pathItem as JsonObject, method);
        if (operation === null || typeof operation !== 'object') continue;
        for (const ref of collectRefs(objectAt(op, 'requestBody'))) mark(ref, 'request');
        for (const ref of collectRefs(objectAt(op, 'responses'))) mark(ref, 'response');
      }
    }
  }
  return roles;
}

function collectRefs(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(collectRefs);
  if (typeof node !== 'object' || node === null) return [];
  const obj = node as JsonObject;
  const refs: string[] = [];
  if (typeof obj['$ref'] === 'string' && obj['$ref'].startsWith(SCHEMA_REF_PREFIX)) {
    refs.push(obj['$ref'].slice(SCHEMA_REF_PREFIX.length));
  }
  for (const value of Object.values(obj)) {
    refs.push(...collectRefs(value));
  }
  return refs;
}

function typeSetOf(schema: JsonObject): Set<string> {
  const { type } = schema;
  const types = new Set(
    (Array.isArray(type) ? type : type === undefined ? [] : [type]).map(String),
  );
  if (schema['nullable'] === true) types.add('null');
  return types;
}

function formatTypes(types: ReadonlySet<string>): string {
  return [...types].sort().join(' or ');
}

function objectsAt(parent: JsonObject, name: string): JsonObject[] {
  const value = parent[name];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is JsonObject => typeof item === 'object' && item !== null && !Array.isArray(item),
  );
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
