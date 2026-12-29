import { isIP } from 'node:net';
import { generateRequestId, hashClientIp } from '@app/domain';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ZkpayRequest } from './http.types.js';

export function createRequestContext(ipHashPepper: string): RequestHandler {
  return (request: Request, res: Response, next: NextFunction): void => {
    const req = request as ZkpayRequest;
    req.requestId = generateRequestId();
    req.clientIp = resolveClientIp(request);
    req.clientIpHash = hashClientIp(ipHashPepper, req.clientIp);
    req.auth = { kind: 'anonymous' };
    res.setHeader('X-Request-Id', req.requestId);
    next();
  };
}

/** Nobody can forge the header: only Cloudflare gets past the load balancer, and it overwrites it. */
function resolveClientIp(req: Request): string {
  const forwarded = req.header('cf-connecting-ip') ?? '';
  return isIP(forwarded) !== 0 ? forwarded : (req.socket.remoteAddress ?? '0.0.0.0');
}
