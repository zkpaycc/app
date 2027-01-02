import { SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@zkpay/chains/solana';
import { describe, expect, it } from 'vitest';
import {
  HOOK_WITHOUT_PROGRAM,
  PAUSABLE,
  extendMint,
  transferFee,
  transferHook,
  type MintExtension,
} from '../../../../../test/solana/mint-extensions.js';
import { findMintProblem } from './solana-mint.js';

const TRANSFER_FEE = transferFee(100);
const NEW_ACCOUNTS_OPEN: MintExtension = [6, Uint8Array.of(1)];
const NEW_ACCOUNTS_FROZEN: MintExtension = [6, Uint8Array.of(2)];
const NON_TRANSFERABLE: MintExtension = [9, new Uint8Array()];
const HOOK_WITH_PROGRAM = transferHook(new Uint8Array(32).fill(1));

const classic = { owner: TOKEN_PROGRAM_ID, data: Buffer.alloc(82) };

const mintWith = (...extensions: readonly MintExtension[]) => ({
  owner: TOKEN_2022_PROGRAM_ID,
  data: extendMint(classic.data, ...extensions),
});

describe('findMintProblem', () => {
  it.each([
    ['of the first token program', classic],
    ['without extensions', { ...classic, owner: TOKEN_2022_PROGRAM_ID }],
    ['whose extensions let every transfer pass', mintWith(TRANSFER_FEE, NEW_ACCOUNTS_OPEN)],
    [
      'with room for more extensions',
      {
        ...mintWith(TRANSFER_FEE),
        data: Buffer.concat([mintWith(TRANSFER_FEE).data, Buffer.alloc(40)]),
      },
    ],
    ['whose transfer hook names no program', mintWith(HOOK_WITHOUT_PROGRAM)],
  ])('accepts a mint %s', (_, mint) => {
    expect(findMintProblem(mint)).toBeNull();
  });

  it.each([
    ['of another program', { ...classic, owner: SYSTEM_PROGRAM_ID }, 'No token program owns the mint'],
    ['that can be paused', mintWith(TRANSFER_FEE, PAUSABLE), 'The issuer can pause the token'],
    ['that cannot move', mintWith(NON_TRANSFERABLE), 'The token cannot be transferred'],
    ['that freezes new accounts', mintWith(NEW_ACCOUNTS_FROZEN), 'New accounts of the token are frozen'],
    ['that runs code in a transfer', mintWith(HOOK_WITH_PROGRAM), 'Transfers of the token run other code'],
    [
      'with half an extension',
      { ...mintWith(PAUSABLE), data: mintWith(PAUSABLE).data.subarray(0, -1) },
      'The extensions of the mint cannot be read',
    ],
    [
      'that is a token account',
      { ...mintWith(), data: Buffer.alloc(170, 2) },
      'The extensions of the mint cannot be read',
    ],
  ])('refuses a mint %s', (_, mint, problem) => {
    expect(findMintProblem(mint)).toBe(problem);
  });
});
