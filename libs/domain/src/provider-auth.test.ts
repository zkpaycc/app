import { describe, expect, it } from 'vitest';
import { parseMonitorConfig } from './config.js';

const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://zkpay:pass@127.0.0.1:5432/zkpay',
  REDIS_URL: 'redis://127.0.0.1:6379',
};

describe('provider auth variables', () => {
  it('reads every RPC and gRPC auth variable as one header', () => {
    const { providerAuth } = parseMonitorConfig({
      ...BASE,
      SOLANA_RPC_AUTH: 'x-api-key: http-key',
      SOLANA_GRPC_AUTH: ' x-token:grpc-key ',
      SOLANA_GRPC_AUTH_2: 'x-token: other-key',
      ETHEREUM_RPC_AUTH: 'Authorization: Basic dXNlcjpwYXNz',
    });

    expect(providerAuth).toEqual({
      SOLANA_RPC_AUTH: { 'x-api-key': 'http-key' },
      SOLANA_GRPC_AUTH: { 'x-token': 'grpc-key' },
      SOLANA_GRPC_AUTH_2: { 'x-token': 'other-key' },
      ETHEREUM_RPC_AUTH: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
  });

  it('leaves out empty variables and everything else in the environment', () => {
    const { providerAuth } = parseMonitorConfig({
      ...BASE,
      SOLANA_RPC_AUTH: ' ',
      SOLANA_GRPC_AUTH: undefined,
      REALTIME_PUSH_AUTH_MODE: 'gcp_oidc',
    });

    expect(providerAuth).toEqual({});
  });

  it.each(['just-a-key', ': key', 'x-token:', 'x token: key', 'x-token: first\nsecond: line'])(
    'refuses %j without repeating it',
    (value) => {
      let message = '';
      try {
        parseMonitorConfig({ ...BASE, SOLANA_RPC_AUTH: value });
      } catch (err) {
        message = String(err);
      }

      expect(message).toBe('Error: Config error: SOLANA_RPC_AUTH must be "<header>: <key>"');
    },
  );
});
