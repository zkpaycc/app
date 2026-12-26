import {
  CORE_TERM_TAGS,
  decodeId,
  encodeId,
  type AnyFamilyAdapter,
  type DecodedId,
} from '@zkpay/core';
import { NETWORKS, createRegistryClient, getSnapshot, type Asset, type Network } from '@zkpay/registry';
import { resolveAsset } from '@zkpay/sdk/mint';
import { describe, expect, it } from 'vitest';
import { INVENTED_RECORDS, mintInventedId } from '../../../test/invented-family.js';
import { withNetworks } from '../../../test/registry.js';
import { findListedAsset } from './listed-assets.js';
import { RegistryProvider } from './registry.js';

const { BASE, SOLANA_MAINNET } = NETWORKS;
const TOKEN_2022 = 1;

describe('findListedAsset', () => {
  const { client: registry, adapterSet } = new RegistryProvider();
  const { assets } = getSnapshot();

  it('finds every asset that the registry lists', () => {
    const found = assets.map((asset) => find(asset.network, tokenOf(asset)));

    expect(found).toEqual(assets);
  });

  it('finds the coin of a family that core does not know, and none of its tokens', () => {
    const { network, coin } = INVENTED_RECORDS;
    const extended = createRegistryClient(withNetworks(getSnapshot(), [INVENTED_RECORDS]));

    const id = decodeId(mintInventedId(5n));
    const terms = [{ tag: CORE_TERM_TAGS.asset, value: Buffer.of(1) }];
    const tokenId = decodeId(encodeId({ ...id.fields, terms }));

    expect(findListedAsset(id, network, extended)).toEqual(coin);
    expect(findListedAsset(tokenId, network, extended)).toBeUndefined();
  });

  it.each([
    ['a token that the registry does not list', BASE, Buffer.alloc(20, 0xfa)],
    ['a listed token under another token program', SOLANA_MAINNET, usdcUnderToken2022()],
  ])('finds nothing for %s', (_name, network, token) => {
    expect(find(network, token)).toBeUndefined();
  });

  function find(caip2: string, token: Uint8Array | undefined): Asset | undefined {
    const { network, adapter } = lookUp(caip2);
    return findListedAsset(idThatAsksFor(token, network, adapter), network, registry);
  }

  function usdcUnderToken2022(): Uint8Array {
    const usdc = assets.find(({ network, symbol }) => network === SOLANA_MAINNET && symbol === 'USDC');
    const [, ...mint] = (usdc && tokenOf(usdc)) ?? [];
    return Buffer.of(TOKEN_2022, ...mint);
  }

  function tokenOf({ id, network: caip2 }: Asset): Uint8Array | undefined {
    const { network, adapter } = lookUp(caip2);
    return resolveAsset(id, network, registry, adapter).raw ?? undefined;
  }

  function lookUp(caip2: string): { readonly network: Network; readonly adapter: AnyFamilyAdapter } {
    const network = registry.getNetwork(caip2);
    const adapter = adapterSet.getByFamily(network?.family ?? '');
    if (network === undefined || adapter === undefined) throw new Error(`Nothing knows ${caip2}`);
    return { network, adapter };
  }
});

function idThatAsksFor(
  token: Uint8Array | undefined,
  { family, networkRef }: Network,
  { code }: AnyFamilyAdapter,
): DecodedId {
  const address = Buffer.alloc(family === 'eip155' ? 20 : 32, 1);
  const id = encodeId({
    family: code,
    scheme: 1,
    networkRef: Buffer.from(networkRef.slice(2), 'hex'),
    anchor: address,
    destination: address,
    nonce: Buffer.alloc(16, 2),
    terms: token === undefined ? [] : [{ tag: CORE_TERM_TAGS.asset, value: token }],
  });
  return decodeId(id);
}
