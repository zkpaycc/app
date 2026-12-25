import { SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@zkpay/sdk/solana';
import { describe, expect, it } from 'vitest';
import { findMintProblem } from './solana-mint.js';

type Extension = readonly [type: number, value: Uint8Array];

const TRANSFER_FEE: Extension = [1, new Uint8Array(108)];
const NEW_ACCOUNTS_OPEN: Extension = [6, Uint8Array.of(1)];
const NEW_ACCOUNTS_FROZEN: Extension = [6, Uint8Array.of(2)];
const NON_TRANSFERABLE: Extension = [9, new Uint8Array()];
const HOOK_WITHOUT_PROGRAM: Extension = [14, new Uint8Array(64)];
const HOOK_WITH_PROGRAM: Extension = [14, new Uint8Array(64).fill(1, 32)];
const PAUSABLE: Extension = [26, new Uint8Array(33)];

const classic = { owner: TOKEN_PROGRAM_ID, data: new Uint8Array(82) };

function mintWith(...extensions: readonly Extension[]) {
  const entries = extensions.map(([type, value]) => {
    const header = Buffer.alloc(4);
    header.writeUInt16LE(type, 0);
    header.writeUInt16LE(value.length, 2);
    return Buffer.concat([header, value]);
  });
  const data = Buffer.concat([Buffer.alloc(165), Buffer.of(1), ...entries]);
  return { owner: TOKEN_2022_PROGRAM_ID, data };
}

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
