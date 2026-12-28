import { randomBytes } from 'node:crypto';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/sdk/evm/sweep';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
  type RpcLog,
} from 'viem';
import { describe, expect, it } from 'vitest';
import {
  encodeBatch,
  encodeRefusedBatch,
  encodeSweep,
  listFailures,
  toSweepCall,
} from './evm-factory.js';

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

describe('the call of the factory', () => {
  const token = balanceOf(TOKEN_ID);
  const coin = balanceOf(COIN_ID);
  const tokenCall = { ...toSweepCall(token), gasLimit: 150_000n };
  const coinCall = { ...toSweepCall(coin), gasLimit: 90_000n };

  it.each([
    ['a sweep', encodeSweep(toSweepCall(token))],
    ['a batch of one', encodeBatch([tokenCall])],
  ])('sweeps one balance for %s', (_, data) => {
    expect(decode(data)).toEqual({
      functionName: 'sweep',
      args: [addressOf(token), digestOf(token), [TOKEN]],
    });
  });

  it('sweeps several balances at once, each with its gas limit, and names the coin of the chain by the zero address', () => {
    expect(decode(encodeBatch([tokenCall, coinCall]))).toEqual({
      functionName: 'sweepMany',
      args: [
        [
          {
            destination: addressOf(token),
            digest: digestOf(token),
            assets: [TOKEN],
            gasLimit: 150_000n,
          },
          {
            destination: addressOf(coin),
            digest: digestOf(coin),
            assets: [zeroAddress],
            gasLimit: 90_000n,
          },
        ],
      ],
    });
  });

  it('is the same for a batch that the factory refuses, without any destination', () => {
    const refused = [tokenCall, coinCall].map((call) => ({ ...call, destination: zeroAddress }));

    expect(encodeRefusedBatch([tokenCall, coinCall])).toBe(encodeBatch(refused));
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
  const RAN_OUT_OF_GAS = encodeErrorResult({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    errorName: 'RanOutOfGas',
  });

  it('finds none in the receipt of a sweep that worked', () => {
    expect(failuresIn([])).toEqual([]);
  });

  it.each<[string, Hex, string]>([
    ['an error of the contract', RAN_OUT_OF_GAS, 'RanOutOfGas'],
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
    expect(failuresIn([payoutDeferred(FACTORY, bad.depositAddress, TOKEN)])).toEqual([
      { digest: bad.digest, asset: TOKEN_ID, reason: 'The destination refused the payout' },
    ]);
  });

  it('tells two assets of one deposit apart', () => {
    const coin = { ...bad, asset: COIN_ID };
    const listed = listFailures(
      [sweepFailed(FACTORY, 1, bad.depositAddress, RAN_OUT_OF_GAS)],
      { factory: FACTORY, data: encodeSweepsOf([bad, coin]) },
      [bad, coin],
    );
    expect(listed.map(({ asset }) => asset)).toEqual([COIN_ID]);
  });

  it('does not believe other contracts', () => {
    const stranger = getAddress(`0x${'66'.repeat(20)}`);
    const logs = [
      sweepFailed(stranger, 0, good.depositAddress, RAN_OUT_OF_GAS),
      payoutDeferred(stranger, bad.depositAddress, TOKEN),
    ];
    expect(failuresIn(logs)).toEqual([]);
  });

  it('finds only refused payouts in a batch that was made for an older contract', () => {
    const data = encodeFunctionData({
      abi: parseAbi([
        'function sweepMany((address destination, bytes32 digest, address[] assets)[] items)',
      ]),
      args: [swept.map(toSweepCall)],
    });
    const logs = [
      sweepFailed(FACTORY, 0, good.depositAddress, RAN_OUT_OF_GAS),
      payoutDeferred(FACTORY, bad.depositAddress, TOKEN),
    ];

    expect(listFailures(logs, { factory: FACTORY, data }, swept)).toEqual([
      { digest: bad.digest, asset: TOKEN_ID, reason: 'The destination refused the payout' },
    ]);
  });

  function failuresIn(logs: RpcLog[]): ReturnType<typeof listFailures> {
    return listFailures(logs, { factory: FACTORY, data: encodeSweepsOf(swept) }, swept);
  }

  function encodeSweepsOf(balances: readonly ReturnType<typeof balanceOf>[]): Hex {
    return encodeBatch(balances.map((balance) => ({ ...toSweepCall(balance), gasLimit: 150_000n })));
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

function payoutDeferred(emitter: Address, deposit: Address, asset: Address): RpcLog {
  return logOf(
    emitter,
    encodeEventTopics({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      eventName: 'PayoutDeferred',
      args: { deposit, asset },
    }),
    encodeAbiParameters([{ type: 'uint256' }], [1n]),
  );
}

function logOf(address: Address, topics: unknown, data: Hex): RpcLog {
  return { address, topics, data } as RpcLog;
}
