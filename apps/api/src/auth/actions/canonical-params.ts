import { createHash } from 'node:crypto';
import { canonicalizeJcs } from '@app/domain';
import type { ActionParams } from './action.js';

export interface CanonicalParams {
  readonly params: Record<string, unknown>;
  readonly paramsHash: Buffer;
}

/** The order of a list, and a value that is in it twice, do not change what the owner signs. */
export function canonicalizeParams(asked: ActionParams): CanonicalParams {
  const params = Object.fromEntries(
    Object.entries(asked).map(([name, value]) => [name, sortLists(value)]),
  );
  return {
    params,
    paramsHash: createHash('sha256').update(canonicalizeJcs(params), 'utf8').digest(),
  };
}

function sortLists(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const byText = new Map(value.map((entry: unknown) => [canonicalizeJcs(entry), entry]));
  return [...byText].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, entry]) => entry);
}
