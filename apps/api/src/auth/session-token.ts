import { randomBytes } from 'node:crypto';
import type { ApiConfig } from '@app/domain';
import jwt from 'jsonwebtoken';
import { z } from 'zod';

const CLOCK_TOLERANCE_SECONDS = 30;

const claims = z.object({
  ver: z.literal(2),
  sub: z.string(),
  aud: z.string().min(1),
  jti: z.string().min(1),
  exp: z.number(),
  wlt: z.enum(['eoa', 'contract']),
});

export type SessionClaims = z.output<typeof claims>;

export function signSessionToken(
  session: Pick<SessionClaims, 'sub' | 'aud' | 'wlt'>,
  expiresBy: Date | undefined,
  { JWT_ISSUER, JWT_SECRET, JWT_TTL_SECONDS }: ApiConfig,
): { readonly token: string; readonly expiresAt: Date } {
  const iat = Math.floor(Date.now() / 1000);
  const longest = iat + JWT_TTL_SECONDS;
  const asked = expiresBy === undefined ? longest : Math.floor(expiresBy.getTime() / 1000);
  const exp = Math.max(iat + 1, Math.min(longest, asked));
  const token = jwt.sign(
    { ...session, ver: 2, iss: JWT_ISSUER, jti: randomBytes(16).toString('base64url'), iat, exp },
    JWT_SECRET,
    { algorithm: 'HS256', noTimestamp: true },
  );
  return { token, expiresAt: new Date(exp * 1000) };
}

export function readSessionToken(
  token: string,
  { JWT_ISSUER, JWT_SECRET }: ApiConfig,
): SessionClaims | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    return claims.parse(payload);
  } catch {
    return null;
  }
}

export const revokedSessionKey = (sessionId: string): string => `auth:revoked:${sessionId}`;
