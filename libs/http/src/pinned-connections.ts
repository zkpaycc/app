import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { SsrfHttpError } from './ssrf-error.js';
import type { CheckedResolution } from './webhook-url.js';

export interface ConnectionLimits {
  readonly connectMs: number;
  readonly keepIdleMs: number;
  readonly maxSockets?: number;
  readonly maxTotalSockets?: number;
}

export interface PinnedRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
}

const NEW_CONNECTION = false;

class StaleConnectionError extends Error {
  override readonly name = 'StaleConnectionError';
}

export class PinnedConnections {
  private readonly http: http.Agent;
  private readonly https: https.Agent;

  constructor(private readonly limits: ConnectionLimits) {
    const options = {
      keepAlive: true,
      timeout: limits.keepIdleMs,
      ...(limits.maxSockets !== undefined && { maxSockets: limits.maxSockets }),
      ...(limits.maxTotalSockets !== undefined && { maxTotalSockets: limits.maxTotalSockets }),
    };
    this.http = new http.Agent(options);
    this.https = new https.Agent(options);
  }

  /** The caller has to read or destroy the body. */
  async post(target: CheckedResolution, request: PinnedRequest): Promise<http.IncomingMessage> {
    const agent = target.url.protocol === 'https:' ? this.https : this.http;
    try {
      return await this.postOver(agent, target, request);
    } catch (error) {
      if (!(error instanceof StaleConnectionError)) throw error;
      return this.postOver(NEW_CONNECTION, target, request);
    }
  }

  close(): void {
    this.http.destroy();
    this.https.destroy();
  }

  private postOver(
    agent: http.Agent | typeof NEW_CONNECTION,
    { url, record }: CheckedResolution,
    { headers, body, signal }: PinnedRequest,
  ): Promise<http.IncomingMessage> {
    const isSecure = url.protocol === 'https:';
    const options: https.RequestOptions = {
      method: 'POST',
      hostname: record.address,
      ...(isIP(url.hostname) === 0 && { servername: url.hostname }),
      headers: { host: url.host, ...headers },
      agent,
      signal,
    };
    return new Promise((resolve, reject) => {
      const request = (isSecure ? https : http).request(url, options);
      request.once('response', resolve);
      request.on('error', (error: NodeJS.ErrnoException) => {
        const wasClosed = request.reusedSocket && isClosed(error);
        reject(wasClosed ? new StaleConnectionError(error.message) : error);
      });
      this.limitConnecting(request, isSecure ? 'secureConnect' : 'connect');
      request.end(body);
    });
  }

  private limitConnecting(request: http.ClientRequest, connected: 'connect' | 'secureConnect'): void {
    const limit = setTimeout(() => {
      request.destroy(new SsrfHttpError('timeout', 'The receiver took no connection in time'));
    }, this.limits.connectMs);
    const stop = (): void => {
      clearTimeout(limit);
    };
    request.once('close', stop);
    request.once('socket', (socket) => {
      if (request.reusedSocket) stop();
      else socket.once(connected, stop);
    });
  }
}

function isClosed({ code }: NodeJS.ErrnoException): boolean {
  return code === 'ECONNRESET' || code === 'EPIPE';
}
