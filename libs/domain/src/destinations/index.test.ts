import type { AnyFamilyAdapter } from '@zkpay/core';
import { getSnapshot } from '@zkpay/registry';
import { parseSolanaAddress, solanaAdapter, type SolanaAccountInfo } from '@zkpay/chains/solana';
import { describe, expect, it, vi } from 'vitest';
import { validateDestination } from './index.js';

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const WALLET = parseSolanaAddress('GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m');
const DEVNET = getSnapshot().networks.find(({ name }) => name === 'Solana Devnet');
if (DEVNET === undefined) throw new Error('No Solana Devnet in the registry');

function accountOf(change: Partial<SolanaAccountInfo> = {}): SolanaAccountInfo {
  return { lamports: 1n, owner: SYSTEM_PROGRAM, executable: false, data: Buffer.alloc(0), ...change };
}

describe('validateDestination', () => {
  const validate = (
    accounts: { readonly wallet?: SolanaAccountInfo; readonly rentLamports?: number },
    adapter: AnyFamilyAdapter = solanaAdapter,
  ) => {
    const getAccountInfo = vi.fn(() => Promise.resolve(accounts.wallet ?? null));
    const request = vi.fn(({ method }: { readonly method: string }) =>
      method === 'getMinimumBalanceForRentExemption' && accounts.rentLamports !== undefined
        ? Promise.resolve(accounts.rentLamports)
        : Promise.reject(new Error('rent unavailable')),
    );
    const reader = { getAccountInfo, request };
    return validateDestination({ destination: WALLET, network: DEVNET, adapter, reader }).then(
      (result) => ({ result, getAccountInfo }),
    );
  };

  it.each([
    [329_600, '331257'],
    [890_880, '895357'],
  ])(
    'names the first payment a new Solana wallet needs, at %d rent-exempt lamports',
    async (rentLamports, minimum) => {
      const { result, getAccountInfo } = await validate({ rentLamports });

      expect(getAccountInfo).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        status: 'accepted',
        warnings: [
          {
            code: 'unfunded_destination',
            message: expect.stringContaining(`at least ${minimum} lamports`) as string,
          },
        ],
      });
    },
  );

  it('has nothing to say about a wallet that holds SOL', async () => {
    const { result, getAccountInfo } = await validate({
      wallet: accountOf(),
      rentLamports: 329_600,
    });

    expect(getAccountInfo).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: 'accepted', warnings: [] });
  });

  it('accepts a new wallet without the warning when the rent cannot be read', async () => {
    const { result } = await validate({});
    expect(result).toEqual({ status: 'accepted', warnings: [] });
  });

  it('says why a wallet is refused', async () => {
    const { result } = await validate({ wallet: accountOf({ executable: true }) });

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
    const { result } = await validate({ wallet: accountOf() }, { ...solanaAdapter, ...check });
    expect(result).toEqual(expected);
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
