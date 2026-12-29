import pg from 'pg';
import { QueryFailedError } from 'typeorm';

/** SQLSTATE classes for a broken connection, too little room, and a server told to stop. */
const OUTAGES = ['08', '53', '57'];

export class DatabaseUnreachableError extends Error {
  override readonly name = 'DatabaseUnreachableError';

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function isDatabaseOutage(error: unknown): boolean {
  if (error instanceof DatabaseUnreachableError) return true;
  return error instanceof QueryFailedError && isDriverOutage(error.driverError);
}

export function isDriverOutage(error: unknown): boolean {
  if (error instanceof pg.DatabaseError) return OUTAGES.includes(error.code?.slice(0, 2) ?? '');
  // `pg` throws a TypeError for a value that it cannot send, and other errors for the connection.
  return !(error instanceof TypeError);
}
