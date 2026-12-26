import { expect, it } from 'vitest';
import { SEPOLIA, SOLANA_DEVNET, openRegistry, startApi } from '../../../../test/api.js';
import { providerAt, rpcConfigOf } from '../../../../test/provider-at.js';

it('does not start while a network that the registry has open has no node', async () => {
  const settings = {
    RPC_CONFIG_JSON: rpcConfigOf({ [SEPOLIA]: [providerAt('http://127.0.0.1:9')] }),
  };

  await expect(startApi(settings, openRegistry([SEPOLIA, SOLANA_DEVNET]))).rejects.toThrow(
    `Config error: no provider for ${SOLANA_DEVNET}`,
  );
});
