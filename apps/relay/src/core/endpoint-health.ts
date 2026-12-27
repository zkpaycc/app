import type { EntityManager } from 'typeorm';

/** Applies to both registered endpoints and inline payment URLs that have not been deleted/disabled. */
const IN_USE = `deleted_at IS NULL AND status IN ('active', 'failing')`;

/** Any 2xx immediately heals a failing endpoint back to `active` and clears `failing_since`. */
export async function recordSuccess(manager: EntityManager, endpointId: string): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints SET status = 'active', failing_since = NULL, updated_at = now()
     WHERE id = $1 AND ${IN_USE} AND (failing_since IS NOT NULL OR status = 'failing')`,
    [endpointId],
  );
}

/**
 * First failure sets `failing_since = now()` (isolating both registered endpoints and inline URLs
 * into the `failing` lane immediately).
 *
 * Once a delivery exhausts its retries (`isGivenUp`) or failures have persisted for 1 hour, the
 * endpoint enters degraded `status = 'failing'` (subsequent events get 1 immediate try with 0
 * retries, and self-heal back to `active` on the first 2xx).
 */
export async function recordFailure(
  manager: EntityManager,
  endpointId: string,
  isGivenUp: boolean,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints SET failing_since = now(), updated_at = now()
     WHERE id = $1 AND ${IN_USE} AND failing_since IS NULL`,
    [endpointId],
  );
  await manager.query(
    `UPDATE webhook_endpoints SET status = 'failing', updated_at = now()
     WHERE id = $1 AND ${IN_USE} AND status = 'active'
       AND ($2::boolean OR failing_since <= now() - interval '1 hour')`,
    [endpointId, isGivenUp],
  );
}

export async function recordPingSuccess(
  manager: EntityManager,
  endpointId: string,
  url: string,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints
     SET url = $2, pending_url = nullif(pending_url, $2), status = 'active',
         failing_since = NULL, disabled_at = NULL, updated_at = now()
     WHERE id = $1 AND $2 IN (url, pending_url) AND deleted_at IS NULL`,
    [endpointId, url],
  );
}

export async function recordPingFailure(
  manager: EntityManager,
  endpointId: string,
  url: string,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints SET pending_url = NULL, updated_at = now()
     WHERE id = $1 AND pending_url = $2 AND deleted_at IS NULL`,
    [endpointId, url],
  );
}
