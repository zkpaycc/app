import { nativeAssetId } from '@zkpay/core';
import { SUI_NATIVE_COIN_TYPE, normalizeSuiCoinType } from '@zkpay/chains/sui';

const NATIVE_COIN_TYPE = normalizeSuiCoinType(SUI_NATIVE_COIN_TYPE);

export function encodeSuiCoinCaip19(network: string, coinType: string): string {
  const fullType = normalizeSuiCoinType(coinType);
  return fullType === NATIVE_COIN_TYPE
    ? (nativeAssetId('sui', network) ?? `${network}/slip44:784`)
    : `${network}/coin:${encodeURIComponent(fullType)}`;
}
