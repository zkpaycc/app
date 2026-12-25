/**
 * Normalizes TypeORM's `DataSource.query` / `EntityManager.query` return shape for
 * PostgreSQL `RETURNING` clauses.
 *
 * For `SELECT` and `INSERT ... RETURNING`, TypeORM's Postgres driver returns `T[]`.
 * For `UPDATE ... RETURNING` and `DELETE ... RETURNING` (including CTEs ending in `UPDATE`/`DELETE`),
 * TypeORM returns `[T[], number | null]`.
 */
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

/** Writes bytes the way Postgres reads them from JSON. */
export function toByteaText(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes).toString('hex')}`;
}
