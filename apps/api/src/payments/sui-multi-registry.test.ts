import { randomBytes } from 'node:crypto';
import { decodeId, encodeId } from '@zkpay/core';
import { deriveSuiRegistryId, formatSuiAddress, parseSuiAddress } from '@zkpay/sdk/sui';
import { mintId } from '@zkpay/sdk/mint';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUI_TESTNET, bodyOf, refusalOf, startApi, type TestApi } from '../../../../test/api.js';

const SUI_DEST = formatSuiAddress(Buffer.alloc(32, 0x33));

describe('Sui multi-registry API support', () => {
  let api: TestApi;
  let rootId: string;
  let reg0: string;
  let reg1: string;

  beforeAll(async () => {
    api = await startApi({ SUI_EXCLUDED_REGISTRIES: '0' });
    const deployment = api.runtime.registry.client.getSchemeDeployment(SUI_TESTNET, 'sui/1');
    if (deployment?.rootId === undefined) throw new Error('missing sui/1 deployment');
    rootId = deployment.rootId;
    reg0 = deriveSuiRegistryId(rootId, 0n);
    reg1 = deriveSuiRegistryId(rootId, 1n);
  });

  afterAll(async () => {
    await api.close();
  });

  it('accepts Sui payments for both Registry #0 and Registry #1 verified against rootId and packageId', async () => {
    const base = await mintId(
      { network: 'sui-testnet', asset: 'SUI', amount: '1000000000' },
      { destination: SUI_DEST, snapshot: api.runtime.registry.client.getSnapshot() },
    );
    const id0 = encodeId({ ...decodeId(base.id).fields, anchor: parseSuiAddress(reg0) });
    const id1 = encodeId({ ...decodeId(base.id).fields, anchor: parseSuiAddress(reg1) });

    expect((await bodyOf<{ readonly id: string }>(api.anonymous.post('/v2/payments', { id: id0 }), 201)).id).toBe(id0);
    expect((await bodyOf<{ readonly id: string }>(api.anonymous.post('/v2/payments', { id: id1 }), 201)).id).toBe(id1);
  });

  it('refuses a Sui payment whose anchor is not derived from the listed root', async () => {
    const base = await mintId(
      { network: 'sui-testnet', asset: 'SUI', amount: '1000000000' },
      { destination: SUI_DEST, snapshot: api.runtime.registry.client.getSnapshot() },
    );
    const fake = encodeId({ ...decodeId(base.id).fields, anchor: randomBytes(32) });

    const refusal = await refusalOf(api.anonymous.post('/v2/payments', { id: fake }), 422);
    expect(refusal.code).toBe('unsupported_anchor');
  });

  it('mints Sui payment IDs honoring SUI_EXCLUDED_REGISTRIES', async () => {
    const created = await bodyOf<{ readonly id: string }>(
      api.anonymous.post('/v2/payments', {
        network: 'sui-testnet',
        asset: 'SUI',
        amount: '1000000000',
        destination: SUI_DEST,
      }),
      201,
    );

    expect(formatSuiAddress(decodeId(created.id).fields.anchor)).toBe(reg1);
  });
});
