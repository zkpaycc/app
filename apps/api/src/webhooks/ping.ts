import { setTimeout as wait } from 'node:timers/promises';
import { readDeliveryStatus, type Ping, type WebhookDeliveryEntity } from '@app/db';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

/** The endpoint has 5 seconds to answer, and the relay first has to pick the ping up and sign it. */
const LONGEST_WAIT_MS = 6_500;
const BETWEEN_LOOKS_MS = 100;

export async function waitForPing(
  ping: Ping,
  { dataSource }: ApiRuntimeService,
): Promise<WebhookDeliveryEntity['status']> {
  const givesUpAt = performance.now() + LONGEST_WAIT_MS;
  let status: WebhookDeliveryEntity['status'] = 'pending';
  while (status === 'pending' && performance.now() < givesUpAt) {
    await wait(BETWEEN_LOOKS_MS);
    status = await readDeliveryStatus(dataSource.manager, ping);
  }
  return status;
}
