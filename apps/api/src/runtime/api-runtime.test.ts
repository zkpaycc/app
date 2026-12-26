import { mintId } from '@zkpay/sdk/mint';
import { expect, it } from 'vitest';
import {
  SEPOLIA,
  SOLANA_DEVNET,
  openRegistry,
  refusalOf,
  startApi,
} from '../../../../test/api.js';
import { providerAt, rpcConfigOf } from '../../../../test/provider-at.js';

const BASE = 'eip155:8453';
const WALLET = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

it('does not start while a network that the registry has open has no node', async () => {
  const settings = {
    RPC_CONFIG_JSON: rpcConfigOf({ [SEPOLIA]: [providerAt('http://127.0.0.1:9')] }),
  };

  await expect(startApi(settings, openRegistry([SEPOLIA, SOLANA_DEVNET]))).rejects.toThrow(
    `Config error: no provider for ${SOLANA_DEVNET}`,
  );
});

it('does not start when it should close a network that the registry does not list', async () => {
  const settings = { ISSUANCE_CLOSED_NETWORKS: `${SEPOLIA},eip155:845320` };

  await expect(startApi(settings)).rejects.toThrow(
    'Config error: ISSUANCE_CLOSED_NETWORKS names eip155:845320, which the registry does not list',
  );
});

it('takes no payment on a mainnet that it has no nodes for', async () => {
  await using resources = new AsyncDisposableStack();
  const api = resources.adopt(await startApi({ RPC_CONFIG_JSON: '' }), (started) => started.close());
  const { id } = await mintId(
    { network: BASE, asset: 'ETH' },
    { destination: WALLET, snapshot: openRegistry() },
  );

  const refusal = await refusalOf(api.anonymous.post('/v2/payments', { id }), 422);

  expect(refusal).toMatchObject({
    code: 'network_not_active',
    message: `This server has no nodes for "${BASE}".`,
    param: 'id',
  });
});
