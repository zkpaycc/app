import { SUI_NATIVE_COIN_TYPE, normalizeSuiAddress } from '@zkpay/sdk/sui';

const NATIVE_COIN_TYPE = toFullCoinType(SUI_NATIVE_COIN_TYPE);

/** Writes every address in the type in full, nested ones included, as the SDK does. */
export function toFullCoinType(coinType: string): string {
  const compact = coinType.trim().replace(/\s*([<>,])\s*/g, '$1');
  return compact.replace(
    /(^|[<,])(?:0x)?([0-9a-fA-F]{1,64})(?=::)/g,
    (_match, separator: string, hex: string) => `${separator}${normalizeSuiAddress(`0x${hex}`)}`,
  );
}

export function encodeSuiCoinCaip19(network: string, coinType: string): string {
  const fullType = toFullCoinType(coinType);
  return fullType === NATIVE_COIN_TYPE
    ? `${network}/slip44:784`
    : `${network}/coin:${encodeURIComponent(fullType)}`;
}
