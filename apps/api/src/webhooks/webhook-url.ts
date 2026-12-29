import { API_ERROR_CODES } from '@app/domain';
import { SsrfHttpError, validateAndResolveWebhookUrl } from '@app/http';
import { unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

const SSRF_BLOCKED_CODES = new Set(['url_not_allowed', 'ip_not_allowed']);

/** A receiver that checks signatures refuses the unsigned probe with 400, 401 or 403. */
function isReachableProbeStatus(statusCode: number): boolean {
  return (
    (statusCode >= 200 && statusCode < 300) ||
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403
  );
}

/** Resolves the host, so never call it inside a transaction. */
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
