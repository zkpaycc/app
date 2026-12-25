import type {
  EventEntity,
  OwnerDelivery,
  OwnerEvent,
  WebhookAttemptEntity,
  WebhookEndpointEntity,
} from '@app/db';
import { WEBHOOK_ENVELOPE_VERSION, formatUtcSeconds, renderEvent } from '@app/domain';
import { encodeId } from '@zkpay/core';
import type { DeliveryAttemptDto, EventDetailDto } from '../openapi/events.dto.js';
import type { WebhookEndpointDto } from '../openapi/webhook-endpoints.dto.js';

export function showEndpoint(endpoint: WebhookEndpointEntity): WebhookEndpointDto {
  return {
    id: endpoint.id,
    url: endpoint.url,
    pending_url: endpoint.pendingUrl,
    envelope_version: endpoint.envelopeVersion,
    status: endpoint.status,
    types: endpoint.types,
    failing_since: showTime(endpoint.failingSince),
    disabled_at: showTime(endpoint.disabledAt),
    created_at: formatUtcSeconds(endpoint.createdAt),
    updated_at: formatUtcSeconds(endpoint.updatedAt),
  };
}

export function showEvent({ event, paymentIdBytes, deliveries }: OwnerEvent) {
  return {
    id: event.id,
    type: event.type,
    created_at: formatUtcSeconds(event.createdAt),
    payment: paymentIdBytes === null ? null : encodeId(paymentIdBytes),
    deliveries: deliveries.map((delivery) => showDelivery(event, delivery)),
  };
}

export function showEventDetail(
  found: OwnerEvent,
  attempts: readonly WebhookAttemptEntity[],
): EventDetailDto {
  const byEndpoint = Map.groupBy(attempts, ({ endpointId }) => endpointId);
  return {
    ...showEvent(found),
    bodies: { [WEBHOOK_ENVELOPE_VERSION]: new TextDecoder().decode(renderEvent(found.event)) },
    deliveries: found.deliveries.map((delivery) => ({
      ...showDelivery(found.event, delivery),
      attempts: (byEndpoint.get(delivery.endpointId) ?? []).map(showAttempt),
    })),
  };
}

function showDelivery(event: EventEntity, delivery: OwnerDelivery) {
  return {
    id: deliveryId(event, delivery.endpointId),
    endpoint_id: delivery.endpointId,
    envelope_version: WEBHOOK_ENVELOPE_VERSION,
    status: delivery.status,
    attempt_count: delivery.attempts,
    last_status_code: delivery.lastStatusCode,
    last_error: delivery.lastError,
  };
}

function showAttempt(attempt: WebhookAttemptEntity): DeliveryAttemptDto {
  return {
    attempt: attempt.attempt,
    at: formatUtcSeconds(attempt.createdAt),
    status_code: attempt.statusCode,
    duration_ms: attempt.durationMs,
    error: attempt.error,
    signer_address: attempt.signerAddress,
  };
}

function showTime(time: Date | null): string | null {
  return time === null ? null : formatUtcSeconds(time);
}

export function deliveryId({ id }: EventEntity, endpointId: string): string {
  return `${id}:${endpointId}`;
}
