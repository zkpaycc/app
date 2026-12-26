import type { Request } from 'express';

export type Role = 'owner' | 'staff';
export type ApiKeyScope = 'payments:read' | 'payments:write';

export type RequestAuth =
  | { readonly kind: 'anonymous' }
  | {
      readonly kind: 'session';
      readonly account: string;
      readonly family: string;
      readonly address: string;
      readonly wallet: 'eoa' | 'contract';
      readonly jti: string;
      readonly exp: number;
      readonly origin: string;
      readonly merchantId: string | null;
      readonly walletId: string | null;
      readonly role: Role | null;
    }
  | {
      readonly kind: 'api_key';
      readonly keyId: string;
      readonly prefix: string;
      readonly merchantId: string;
      readonly scopes: readonly ApiKeyScope[];
      readonly testMode: boolean;
    };

export type SessionAuth = Extract<RequestAuth, { readonly kind: 'session' }>;
export type ApiKeyAuth = Extract<RequestAuth, { readonly kind: 'api_key' }>;

export interface ZkpayRequest extends Request {
  requestId: string;
  clientIp: string;
  clientIpHash: Buffer;
  auth: RequestAuth;
}
