import { describe, expect, it } from 'vitest';
import { encodeSuiCoinCaip19 } from './sui-coin-type.js';

const NETWORK = 'sui:mainnet';
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

describe('encodeSuiCoinCaip19', () => {
  const full = (address: string): string => `0x${address.padStart(64, '0')}`;
  const coin = (type: string): string => `${NETWORK}/coin:${encodeURIComponent(type)}`;

  it.each([
    ['0x2::sui::SUI', `${NETWORK}/slip44:784`],
    [`${full('2')}::sui::SUI`, `${NETWORK}/slip44:784`],
    [`${full('2').slice(2)}::sui::SUI`, `${NETWORK}/slip44:784`],
    ['0xdead::sui::SUI', coin(`${full('dead')}::sui::SUI`)],
    [
      `0xabc::pool::LP<0x2::sui::SUI, ${USDC}>`,
      coin(`${full('abc')}::pool::LP<${full('2')}::sui::SUI,${USDC}>`),
    ],
  ])('names %s', (type, asset) => {
    expect(encodeSuiCoinCaip19(NETWORK, type)).toBe(asset);
  });
});
