import { closeDeliveries, unwrapReturningRows } from '@app/db';
import type { EntityManager } from 'typeorm';

/** Without the URL of a payment, as nobody could turn it on again. Only a ping activates one. */
const IN_USE = `merchant_id IS NOT NULL AND deleted_at IS NULL AND status IN ('active', 'failing')`;

export async function recordSuccess(manager: EntityManager, endpointId: string): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints SET status = 'active', failing_since = NULL, updated_at = now()
     WHERE id = $1 AND ${IN_USE} AND failing_since IS NOT NULL`,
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
       AND failing_since <= now() - interval '24 hours'`,
    [endpointId],
  );
  if (isGivenUp) await disableAfterAWeek(manager, endpointId);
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

async function disableAfterAWeek(manager: EntityManager, endpointId: string): Promise<void> {
  const disabled = unwrapReturningRows(
    await manager.query(
      `UPDATE webhook_endpoints SET status = 'disabled', disabled_at = now(), updated_at = now()
       WHERE id = $1 AND ${IN_USE} AND failing_since <= now() - interval '7 days'
       RETURNING id`,
      [endpointId],
    ),
  );
  if (disabled.length > 0) await closeDeliveries(manager, [endpointId]);
}
