import { API_ERROR_CODES } from '@app/domain';
import { SsrfHttpError, validateAndResolveWebhookUrl } from '@app/http';
import { unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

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
