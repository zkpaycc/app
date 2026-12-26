import { randomBytes } from 'node:crypto';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/sdk/evm/sweep';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  getAddress,
  zeroAddress,
  type Address,
  type Hex,
  type RpcLog,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { encodeSweep, listFailures, toSweepCall } from './evm-factory.js';

const NETWORK = 'eip155:8453';
const FACTORY = getAddress(`0x${'fa'.repeat(20)}`);
const TOKEN = getAddress(`0x${'cc'.repeat(20)}`);
const TOKEN_ID = `${NETWORK}/erc20:${TOKEN.toLowerCase()}`;
const COIN_ID = `${NETWORK}/slip44:60`;

const balanceOf = (asset: string) => ({
  digest: randomBytes(32),
  asset,
  destination: randomBytes(20),
  depositAddress: getAddress(`0x${randomBytes(20).toString('hex')}`),
});

describe('encodeSweep', () => {
  const token = balanceOf(TOKEN_ID);
  const coin = balanceOf(COIN_ID);

  it('sweeps one balance on its own', () => {
    expect(decode(encodeSweep([toSweepCall(token)]))).toEqual({
      functionName: 'sweep',
      args: [addressOf(token), digestOf(token), [TOKEN]],
    });
  });

  it('sweeps several balances in one call, and names the coin of the chain by the zero address', () => {
    expect(decode(encodeSweep([toSweepCall(token), toSweepCall(coin)]))).toEqual({
      functionName: 'sweepMany',
      args: [
        [
          { destination: addressOf(token), digest: digestOf(token), assets: [TOKEN] },
          { destination: addressOf(coin), digest: digestOf(coin), assets: [zeroAddress] },
        ],
      ],
    });
  });

  function decode(data: Hex): unknown {
    return decodeFunctionData({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, data });
  }

  function digestOf({ digest }: { digest: Buffer }): Hex {
    return `0x${digest.toString('hex')}`;
  }

  function addressOf({ destination }: { destination: Buffer }): Address {
    return getAddress(`0x${destination.toString('hex')}`);
  }
});

describe('listFailures', () => {
  const good = balanceOf(TOKEN_ID);
  const bad = balanceOf(TOKEN_ID);
  const swept = [good, bad];
  const FEE_GAS_TOO_LOW = encodeErrorResult({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    errorName: 'FeeGasTooLow',
  });

  it('finds none in the receipt of a sweep that worked', () => {
    expect(failuresIn([])).toEqual([]);
  });

  it.each<[string, Hex, string]>([
    ['an error of the contract', FEE_GAS_TOO_LOW, 'FeeGasTooLow'],
    ['a message', encodeErrorResult({ abi: MESSAGE_ABI, args: ['frozen'] }), 'Error: frozen'],
    [
      'a message that is no line of text',
      encodeErrorResult({ abi: MESSAGE_ABI, args: ['frozen\0for now\n'] }),
      'Error: frozen for now ',
    ],
    ['nothing', '0x', 'The sweep failed without a reason'],
    ['bytes nobody knows', '0xdeadbeef', 'The sweep failed without a reason'],
  ])('names the balance whose sweep failed with %s', (_, reason, expected) => {
    expect(failuresIn([sweepFailed(FACTORY, 1, bad.depositAddress, reason)])).toEqual([
      { digest: bad.digest, asset: TOKEN_ID, reason: expected },
    ]);
  });

  it('names the balance whose payout was refused', () => {
    expect(failuresIn([payoutDeferred(bad.depositAddress, TOKEN)])).toEqual([
      { digest: bad.digest, asset: TOKEN_ID, reason: 'The destination refused the payout' },
    ]);
  });

  it('tells two assets of one deposit apart', () => {
    const coin = { ...bad, asset: COIN_ID };
    const calls = [bad, coin].map(toSweepCall);
    const listed = listFailures(
      [sweepFailed(FACTORY, 1, bad.depositAddress, FEE_GAS_TOO_LOW)],
      { factory: FACTORY, data: encodeSweep(calls) },
      [bad, coin],
    );
    expect(listed.map(({ asset }) => asset)).toEqual([COIN_ID]);
  });

  it('does not believe other contracts', () => {
    const stranger = getAddress(`0x${'66'.repeat(20)}`);
    const logs = [
      sweepFailed(stranger, 0, good.depositAddress, FEE_GAS_TOO_LOW),
      payoutDeferred(stranger, TOKEN),
    ];
    expect(failuresIn(logs)).toEqual([]);
  });

  function failuresIn(logs: RpcLog[]): ReturnType<typeof listFailures> {
    return listFailures(logs, { factory: FACTORY, data: encodeSweep(swept.map(toSweepCall)) }, swept);
  }
});

const MESSAGE_ABI = [
  { type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] },
] as const;

function sweepFailed(emitter: Address, index: number, deposit: Address, reason: Hex): RpcLog {
  return logOf(
    emitter,
    encodeEventTopics({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      eventName: 'SweepFailed',
      args: { index: BigInt(index), deposit },
    }),
    encodeAbiParameters([{ type: 'bytes' }], [reason]),
  );
}

function payoutDeferred(emitter: Address, asset: Address): RpcLog {
  return logOf(
    emitter,
    encodeEventTopics({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      eventName: 'PayoutDeferred',
      args: { asset },
    }),
    encodeAbiParameters([{ type: 'uint256' }], [1n]),
  );
}

function logOf(address: Address, topics: unknown, data: Hex): RpcLog {
  return { address, topics, data } as RpcLog;
}
