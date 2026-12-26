import pg from 'pg';
import { QueryFailedError } from 'typeorm';

/** SQLSTATE classes for a broken connection, too little room, and a server that was told to stop. */
const OUTAGES = ['08', '53', '57'];

export class DatabaseUnreachableError extends Error {
  override readonly name = 'DatabaseUnreachableError';

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Tells a database that cannot answer from one that refuses what it was asked. */
export function isDatabaseOutage(error: unknown): boolean {
  if (error instanceof DatabaseUnreachableError) return true;
  if (!(error instanceof QueryFailedError)) return false;
  const driverError: unknown = error.driverError;
  if (driverError instanceof pg.DatabaseError) {
    return OUTAGES.includes(driverError.code?.slice(0, 2) ?? '');
  }
  // `pg` throws a TypeError for a value that it cannot send, and other errors for the connection.
  return !(driverError instanceof TypeError);
}
