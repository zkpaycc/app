import { API_ERROR_CODES } from '@app/domain';
import { SsrfHttpError, validateAndResolveWebhookUrl } from '@app/http';
import { unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

const SSRF_BLOCKED_CODES = new Set(['url_not_allowed', 'ip_not_allowed']);

/**
 * Statuses proving a live webhook handler responded within 5s:
 * - `2xx`: receiver accepted the probe.
 * - `400`/`401`/`403`: signature-verifying receiver (e.g. `@zkpay/sdk`) rejected the unsigned probe.
 */
function isReachableProbeStatus(statusCode: number): boolean {
  return (
    (statusCode >= 200 && statusCode < 300) ||
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403
  );
}

/** Resolves the host, so it never runs inside of a transaction. */
export async function assertWebhookUrlAllowed(
  url: string,
  param: 'url' | 'webhook_url',
  { config }: ApiRuntimeService,
): Promise<void> {
  try {
    await validateAndResolveWebhookUrl(url, { allowLocalhost: config.ALLOW_LOCAL_WEBHOOKS });
  } catch (error) {
    if (!(error instanceof SsrfHttpError)) throw error;
    throw unprocessable(
      API_ERROR_CODES.webhookUrlNotAllowed,
      `${param} must start with https:// and name a server that is public.`,
      param,
    );
  }
}

/**
 * Verifies an inline `webhook_url` is both SSRF-safe AND live/reachable within 5 seconds before
 * storing the payment. Rejects private/disallowed URLs with `webhook_url_not_allowed` and dead,
 * hanging (>5s), redirecting, 404/405/410/429, or 5xx URLs with `endpoint_unreachable`.
 */
export async function assertWebhookUrlReachable(
  url: string,
  param: 'url' | 'webhook_url',
  { webhookProbeClient }: ApiRuntimeService,
): Promise<void> {
  let statusCode: number;
  try {
    ({ statusCode } = await webhookProbeClient.probe(url));
  } catch (error) {
    if (!(error instanceof SsrfHttpError)) throw error;
    if (SSRF_BLOCKED_CODES.has(error.code)) {
      throw unprocessable(
        API_ERROR_CODES.webhookUrlNotAllowed,
        `${param} must start with https:// and name a server that is public.`,
        param,
      );
    }
    throw unprocessable(
      API_ERROR_CODES.endpointUnreachable,
      `${param} did not respond within 5 seconds or could not be reached.`,
      param,
    );
  }
  if (!isReachableProbeStatus(statusCode)) {
    throw unprocessable(
      API_ERROR_CODES.endpointUnreachable,
      `${param} answered with HTTP ${String(statusCode)} instead of a live webhook response.`,
      param,
    );
  }
}
