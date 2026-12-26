import type { IncomingMessage } from 'node:http';
import { PinnedConnections, type ConnectionLimits } from './pinned-connections.js';
import { SsrfHttpError } from './ssrf-error.js';
import { validateAndResolveWebhookUrl, type ResolveWebhookUrlOptions } from './webhook-url.js';

const MAX_BODY_BYTES = 65_536;
const DEFAULT_LIMITS: SsrfSafeClientLimits = {
  connectMs: 3_000,
  totalMs: 10_000,
  keepIdleMs: 5_000,
};

export interface SsrfSafeClientLimits extends ConnectionLimits {
  /** Without looking up the host, which has a limit of its own. */
  readonly totalMs: number;
}

export interface SsrfSafeClientOptions extends ResolveWebhookUrlOptions {
  readonly limits?: Partial<SsrfSafeClientLimits>;
}

export interface SsrfPostRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly signal?: AbortSignal;
}

export interface SsrfPostResponse {
  readonly statusCode: number;
}

export class SsrfSafeClient {
  private readonly limits: SsrfSafeClientLimits;
  private readonly connections: PinnedConnections;

  constructor(private readonly options: SsrfSafeClientOptions = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.connections = new PinnedConnections(this.limits);
  }

  async post({ url, headers, body, signal }: SsrfPostRequest): Promise<SsrfPostResponse> {
    const target = await validateAndResolveWebhookUrl(url, this.options);
    const timeout = AbortSignal.timeout(this.limits.totalMs);
    const either = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    try {
      const answer = await this.connections.post(target, { headers, body, signal: either });
      await dropBody(answer).catch(() => null);
      return { statusCode: finalStatusOf(answer) };
    } catch (error) {
      if (error instanceof SsrfHttpError) throw error;
      if (signal?.aborted === true) throw new SsrfHttpError('aborted', 'The caller stopped');
      if (timeout.aborted) throw new SsrfHttpError('timeout', 'The receiver did not answer in time');
      throw new SsrfHttpError('network_error', error instanceof Error ? error.message : String(error));
    }
  }

  close(): void {
    this.connections.close();
  }
}

/** Reads it to its end, as only then the connection can take another request. */
async function dropBody(answer: IncomingMessage): Promise<void> {
  let bytes = 0;
  for await (const chunk of answer) {
    bytes += (chunk as Buffer).length;
    if (bytes > MAX_BODY_BYTES) return;
  }
}

function finalStatusOf({ statusCode = 0 }: IncomingMessage): number {
  if (statusCode >= 300 && statusCode < 400) {
    throw new SsrfHttpError('redirect_not_followed', `Redirect ${String(statusCode)} not followed`);
  }
  return statusCode;
}
