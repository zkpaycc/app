import type { AnyFamilyAdapter, SolanaAccountInfo } from '@zkpay/core';
import { getSnapshot } from '@zkpay/registry';
import { parseSolanaAddress, solanaAdapter } from '@zkpay/sdk/solana';
import { describe, expect, it } from 'vitest';
import { validateDestination } from './index.js';

const RENT_ACCOUNT = 'SysvarRent111111111111111111111111111111111';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const WALLET = parseSolanaAddress('GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m');
const DEVNET = getSnapshot().networks.find(({ name }) => name === 'Solana Devnet');
if (DEVNET === undefined) throw new Error('No Solana Devnet in the registry');

function accountOf(change: Partial<SolanaAccountInfo> = {}): SolanaAccountInfo {
  return { lamports: 1n, owner: SYSTEM_PROGRAM, executable: false, data: Buffer.alloc(0), ...change };
}

function rentOf(lamportsPerByte: bigint, threshold: number): SolanaAccountInfo {
  const data = Buffer.alloc(17);
  data.writeBigUInt64LE(lamportsPerByte, 0);
  data.writeDoubleLE(threshold, 8);
  return accountOf({ data });
}

describe('validateDestination', () => {
  const validate = (
    accounts: { readonly wallet?: SolanaAccountInfo; readonly rent?: SolanaAccountInfo },
    adapter: AnyFamilyAdapter = solanaAdapter,
  ) => {
    const reader = {
      getAccountInfo: (address: string) =>
        Promise.resolve((address === RENT_ACCOUNT ? accounts.rent : accounts.wallet) ?? null),
    };
    return validateDestination({ destination: WALLET, network: DEVNET, adapter, reader });
  };

  it.each([
    [2_575n, 1, '331257'],
    [3_480n, 2, '895357'],
  ])(
    'names the first payment a new Solana wallet needs, at %d lamports a byte times %d',
    async (lamportsPerByte, threshold, minimum) => {
      const result = await validate({ rent: rentOf(lamportsPerByte, threshold) });

      expect(result).toEqual({
        status: 'accepted',
        warnings: [
          {
            code: 'solana_unfunded_destination',
            message: expect.stringContaining(`at least ${minimum} lamports`) as string,
          },
        ],
      });
    },
  );

  it('has nothing to say about a wallet that holds SOL', async () => {
    const result = await validate({ wallet: accountOf(), rent: rentOf(2_575n, 1) });

    expect(result).toEqual({ status: 'accepted', warnings: [] });
  });

  it('accepts a new wallet without the warning when the rent cannot be read', async () => {
    expect(await validate({})).toEqual({ status: 'accepted', warnings: [] });
  });

  it('says why a wallet is refused', async () => {
    const result = await validate({ wallet: accountOf({ executable: true }) });

    expect(result).toEqual({
      status: 'refused',
      refusal: {
        code: 'destination_invalid',
        reason: 'destination_executable',
        message: expect.any(String) as string,
      },
    });
  });

  it.each<[string, Pick<AnyFamilyAdapter, 'checkDestination'>, object]>([
    [
      'that did not answer',
      { checkDestination: () => Promise.resolve({ status: 'unchecked', reason: 'reader-failed' }) },
      { status: 'unread', network: DEVNET.caip2 },
    ],
    [
      'whose family has no check',
      {
        checkDestination: () =>
          Promise.resolve({ status: 'unchecked', reason: 'no-check-for-family' }),
      },
      { status: 'accepted', warnings: [] },
    ],
  ])('tells apart a network %s', async (_name, check, expected) => {
    expect(await validate({ wallet: accountOf() }, { ...solanaAdapter, ...check })).toEqual(expected);
  });

  it('takes a network that cannot be asked for one that did not answer', async () => {
    const result = await validateDestination({
      destination: WALLET,
      network: DEVNET,
      adapter: solanaAdapter,
      reader: undefined,
    });

    expect(result).toEqual({ status: 'unread', network: DEVNET.caip2 });
  });
});
