/** TypeORM answers `UPDATE` and `DELETE ... RETURNING` with `[rows, count]`, all else with rows. */
export function unwrapReturningRows<T>(raw: unknown): T[] {
  if (
    Array.isArray(raw) &&
    raw.length === 2 &&
    Array.isArray(raw[0]) &&
    (typeof raw[1] === 'number' || raw[1] === null)
  ) {
    return raw[0] as T[];
  }
  return Array.isArray(raw) ? (raw as T[]) : [];
}

export function toByteaText(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes).toString('hex')}`;
}
