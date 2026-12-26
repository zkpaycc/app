import {
  listResendTargets,
  resendOwnerEvent,
  type DeliveryKey,
  type OwnerScope,
  type ResendTarget,
} from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { notFound } from '../common/refusals.js';

export interface Resend {
  readonly eventSeq: string;
  readonly endpointId: string | undefined;
}

export async function sendAgain(
  dataSource: DataSource,
  scope: OwnerScope,
  resend: Resend,
): Promise<DeliveryKey[]> {
  const opened = await dataSource.transaction(async (manager) =>
    resendOwnerEvent(manager, resend.eventSeq, await chooseEndpoints(manager, scope, resend)),
  );
  if (opened.length === 0) throw deliveryInProgress();
  return opened;
}

export async function chooseEndpoints(
  manager: EntityManager,
  scope: OwnerScope,
  { eventSeq, endpointId }: Resend,
): Promise<string[]> {
  const asked = askedFor(await listResendTargets(manager, scope, eventSeq), endpointId);
  const active = asked.filter(({ isActive }) => isActive);
  const ready = active.filter(({ isInProgress }) => !isInProgress);
  if (ready.length > 0) return ready.map((target) => target.endpointId);
  if (active.length > 0) throw deliveryInProgress();
  if (asked.length === 0 && endpointId === undefined) throw notFound('Webhook endpoint');
  throw new ApiDomainError(
    409,
    API_ERROR_CODES.endpointInactive,
    'The endpoint is disabled or deleted. A ping that it answers turns a disabled one on again.',
  );
}

function askedFor(targets: ResendTarget[], endpointId: string | undefined): ResendTarget[] {
  if (endpointId !== undefined) {
    return targets.filter((target) => target.endpointId === endpointId);
  }
  const before = targets.filter(({ wasSent }) => wasSent);
  return before.length > 0 ? before : targets;
}

function deliveryInProgress(): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.deliveryInProgress,
    'This event is still being sent. Send it again once that has ended.',
  );
}
