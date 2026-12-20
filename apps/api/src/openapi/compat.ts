import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OpenApiBreakingChange {
  readonly path: string;
  readonly reason: string;
}

type JsonObj = Record<string, unknown>;

function asObj(value: unknown): JsonObj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObj)
    : {};
}

/**
 * Compares two OpenAPI 3.1.0 documents and flags any breaking change (`API-07`, `ARCH-05`):
 * - removed path or HTTP method operation
 * - removed top-level webhook entry
 * - removed schema or schema property
 * - changed property `type`
 * - removed value from an open enum's `x-known-values` list
 */
export function checkOpenApiCompat(
  baseline: JsonObj,
  candidate: JsonObj,
): OpenApiBreakingChange[] {
  const errors: OpenApiBreakingChange[] = [];

  // 1. Paths & operations
  const basePaths = asObj(baseline['paths']);
  const candPaths = asObj(candidate['paths']);
  for (const [p, baseOpsRaw] of Object.entries(basePaths)) {
    if (!(p in candPaths)) {
      errors.push({ path: `paths.${p}`, reason: 'Path was removed' });
      continue;
    }
    const baseOps = asObj(baseOpsRaw);
    const candOps = asObj(candPaths[p]);
    for (const method of Object.keys(baseOps)) {
      if (!(method in candOps)) {
        errors.push({ path: `paths.${p}.${method}`, reason: 'Operation was removed' });
      }
    }
  }

  // 2. Webhooks
  const baseWebhooks = asObj(baseline['webhooks']);
  const candWebhooks = asObj(candidate['webhooks']);
  for (const hook of Object.keys(baseWebhooks)) {
    if (!(hook in candWebhooks)) {
      errors.push({ path: `webhooks.${hook}`, reason: 'Webhook event was removed' });
    }
  }

  // 3. Component schemas, properties, types, and open-enum x-known-values
  const baseSchemas = asObj(asObj(baseline['components'])['schemas']);
  const candSchemas = asObj(asObj(candidate['components'])['schemas']);
  for (const [schemaName, baseSchemaRaw] of Object.entries(baseSchemas)) {
    if (!(schemaName in candSchemas)) {
      errors.push({ path: `components.schemas.${schemaName}`, reason: 'Schema was removed' });
      continue;
    }
    const baseProps = asObj(asObj(baseSchemaRaw)['properties']);
    const candProps = asObj(asObj(candSchemas[schemaName])['properties']);
    for (const [propName, basePropRaw] of Object.entries(baseProps)) {
      if (!(propName in candProps)) {
        errors.push({
          path: `components.schemas.${schemaName}.properties.${propName}`,
          reason: 'Property was removed',
        });
        continue;
      }
      const baseProp = asObj(basePropRaw);
      const candProp = asObj(candProps[propName]);
      const baseType = baseProp['type'];
      const candType = candProp['type'];
      const normalizeType = (t: unknown): string =>
        Array.isArray(t) ? JSON.stringify([...(t as unknown[])].map(String).sort()) : JSON.stringify(t);
      if (baseType !== undefined && normalizeType(baseType) !== normalizeType(candType)) {
        errors.push({
          path: `components.schemas.${schemaName}.properties.${propName}`,
          reason: `Property type changed from ${JSON.stringify(baseType)} to ${JSON.stringify(candType)}`,
        });
      }
      if (Array.isArray(baseProp['x-known-values'])) {
        const candKnown = new Set(
          Array.isArray(candProp['x-known-values'])
            ? (candProp['x-known-values'] as unknown[]).map(String)
            : [],
        );
        for (const val of baseProp['x-known-values'] as unknown[]) {
          if (!candKnown.has(String(val))) {
            errors.push({
              path: `components.schemas.${schemaName}.properties.${propName}.x-known-values`,
              reason: `Known enum value "${String(val)}" was removed`,
            });
          }
        }
      }
    }
  }

  return errors;
}

function runCli(): void {
  const [baselinePath, candidatePath] = process.argv.slice(2);
  if (baselinePath === undefined || candidatePath === undefined) {
    process.stderr.write('Usage: node openapi-compat.js <baseline.json> <candidate.json>\n');
    process.exit(1);
  }
  const base = JSON.parse(readFileSync(baselinePath, 'utf8')) as JsonObj;
  const cand = JSON.parse(readFileSync(candidatePath, 'utf8')) as JsonObj;
  const violations = checkOpenApiCompat(base, cand);
  if (violations.length > 0) {
    for (const v of violations) {
      process.stderr.write(`BREAKING [${v.path}]: ${v.reason}\n`);
    }
    process.exit(1);
  }
  process.stdout.write('OK: OpenAPI compatibility check passed (additive-only)\n');
}

const isDirectExec =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExec) {
  runCli();
}
