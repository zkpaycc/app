export interface DatabaseLimits {
  readonly connections: number;
  readonly longestConnectMs?: number;
  readonly longestQueryMs?: number;
}

/** All processes together have to stay below the 100 connections Postgres accepts. */
export const DATABASE_LIMITS = {
  api: { connections: 4, longestQueryMs: 10_000 },
  worker: { connections: 10, longestQueryMs: 30_000 },
  migrate: { connections: 2 },
} as const satisfies Readonly<Record<string, DatabaseLimits>>;
