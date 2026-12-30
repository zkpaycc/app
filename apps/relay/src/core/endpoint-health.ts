import type { EntityManager } from 'typeorm';

const IN_USE = `deleted_at IS NULL AND status IN ('active', 'failing')`;

export async function recordSuccess(manager: EntityManager, endpointId: string): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints SET status = 'active', failing_since = NULL, updated_at = now()
     WHERE id = $1 AND ${IN_USE} AND (failing_since IS NOT NULL OR status = 'failing')`,
    [endpointId],
  );
}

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
     SET url = $2,
         types = CASE WHEN pending_url = $2 AND pending_types_set THEN pending_types ELSE types END,
         pending_url = nullif(pending_url, $2),
         pending_types = CASE WHEN pending_url = $2 THEN NULL ELSE pending_types END,
         pending_types_set = CASE WHEN pending_url = $2 THEN false ELSE pending_types_set END,
         status = 'active',
         failing_since = NULL,
         updated_at = now()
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
    `UPDATE webhook_endpoints
     SET pending_url = NULL, pending_types = NULL, pending_types_set = false, updated_at = now()
     WHERE id = $1 AND pending_url = $2 AND deleted_at IS NULL`,
    [endpointId, url],
  );
}
