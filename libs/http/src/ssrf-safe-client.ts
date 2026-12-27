import type { IncomingMessage } from 'node:http';
import { PinnedConnections, type ConnectionLimits } from './pinned-connections.js';
import { SsrfHttpError } from './ssrf-error.js';
import { validateAndResolveWebhookUrl, type ResolveWebhookUrlOptions } from './webhook-url.js';

const MAX_BODY_BYTES = 65_536;
const MAX_DNS_TIMEOUT_MS = 2_000;
const PROBE_BODY = new TextEncoder().encode('{}');
const PROBE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json',
  'user-agent': 'zkpay-webhooks/2',
  'x-zkpay-probe': '1',
};

const DEFAULT_LIMITS: SsrfSafeClientLimits = {
  connectMs: 2_500,
  totalMs: 5_000,
  keepIdleMs: 5_000,
  maxSockets: 8,
  maxTotalSockets: 256,
};

export interface SsrfSafeClientLimits extends ConnectionLimits {
  /** Unified end-to-end budget covering DNS, connect, TLS, headers, and response body. */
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
    const timeout = AbortSignal.timeout(this.limits.totalMs);
    const either = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    try {
      const target = await validateAndResolveWebhookUrl(url, {
        ...this.options,
        timeoutMs: Math.min(MAX_DNS_TIMEOUT_MS, this.limits.totalMs),
        signal: either,
      });
      if (isAborted(signal)) throw new SsrfHttpError('aborted', 'The caller stopped');
      if (isAborted(timeout)) {
        throw new SsrfHttpError('timeout', 'The receiver did not answer in time');
      }
      const answer = await this.connections.post(target, { headers, body, signal: either });
      await dropBody(answer).catch(() => null);
      if (isAborted(signal)) throw new SsrfHttpError('aborted', 'The caller stopped');
      if (isAborted(timeout)) {
        throw new SsrfHttpError('timeout', 'The receiver did not finish answering in time');
      }
      return { statusCode: finalStatusOf(answer) };
    } catch (error) {
      if (error instanceof SsrfHttpError) {
        if (isAborted(signal)) throw new SsrfHttpError('aborted', 'The caller stopped');
        throw error;
      }
      if (isAborted(signal)) throw new SsrfHttpError('aborted', 'The caller stopped');
      if (isAborted(timeout)) {
        throw new SsrfHttpError('timeout', 'The receiver did not answer in time');
      }
      throw new SsrfHttpError('network_error', error instanceof Error ? error.message : String(error));
    }
  }

  /** Lightweight SSRF-safe reachability check under the same 5s total timeout and redirect guard. */
  probe(url: string, signal?: AbortSignal): Promise<SsrfPostResponse> {
    return this.post({
      url,
      headers: PROBE_HEADERS,
      body: PROBE_BODY,
      ...(signal !== undefined && { signal }),
    });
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
    if (bytes > MAX_BODY_BYTES) {
      answer.destroy();
      return;
    }
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function finalStatusOf({ statusCode = 0 }: IncomingMessage): number {
  if (statusCode >= 300 && statusCode < 400) {
    throw new SsrfHttpError('redirect_not_followed', `Redirect ${String(statusCode)} not followed`);
  }
  return statusCode;
}
