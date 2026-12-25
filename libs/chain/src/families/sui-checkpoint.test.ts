import { GrpcTypes } from '@mysten/sui/grpc';
import { describe, expect, it } from 'vitest';
import { toSuiCheckpoint } from './sui-checkpoint.js';

const SENDER = `0x${'12'.repeat(32)}`;
const COIN = `0x${'0c'.repeat(32)}::usdc::USDC`;

type Checkpoint = Parameters<typeof GrpcTypes.Checkpoint.create>[0];

const complete = (): GrpcTypes.Checkpoint =>
  GrpcTypes.Checkpoint.create({
    sequenceNumber: 8n,
    digest: 'digest-8',
    summary: { previousDigest: 'digest-7', timestamp: { seconds: 1_798_000_000n, nanos: 0 } },
    transactions: [
      {
        digest: 'paid',
        transaction: { sender: SENDER },
        effects: { status: { success: true } },
        balanceChanges: [{ address: SENDER, coinType: COIN, amount: '-7' }],
        events: { events: [{ eventType: '0x1::m::E', contents: { value: Uint8Array.of(1) } }] },
      },
      {
        digest: 'denied',
        transaction: {
          sender: SENDER,
          kind: {
            data: {
              oneofKind: 'programmableTransaction',
              programmableTransaction: {
                inputs: [{ objectId: '0x6' }],
                commands: [
                  {
                    command: {
                      oneofKind: 'moveCall',
                      moveCall: {
                        package: '0x1',
                        module: 'm',
                        function: 'f',
                        typeArguments: [COIN],
                        arguments: [{ input: 0 }, { result: 0 }],
                      },
                    },
                  },
                ],
              },
            },
          },
        },
        effects: {
          status: {
            success: false,
            error: {
              errorDetails: {
                oneofKind: 'coinDenyListError',
                coinDenyListError: { address: SENDER, coinType: COIN },
              },
            },
          },
        },
      },
      {
        digest: 'out-of-gas',
        transaction: { sender: SENDER },
        effects: { status: { success: false, error: { errorDetails: { oneofKind: undefined } } } },
      },
    ],
  } satisfies Checkpoint);

describe('toSuiCheckpoint', () => {
  it('keeps the transactions that succeeded and those that an issuer denied', () => {
    expect(toSuiCheckpoint(complete())).toEqual({
      sequenceNumber: 8n,
      digest: 'digest-8',
      previousDigest: 'digest-7',
      time: new Date(1_798_000_000_000),
      successful: [
        {
          digest: 'paid',
          sender: SENDER,
          balanceChanges: [{ address: SENDER, coinType: COIN, amount: -7n }],
          events: [{ type: '0x1::m::E', contents: Uint8Array.of(1) }],
        },
      ],
      denied: [
        {
          digest: 'denied',
          sender: SENDER,
          coinType: COIN,
          deniedAddress: SENDER,
          calls: [
            {
              target: '0x1::m::f',
              typeArguments: [COIN],
              inputs: [expect.objectContaining({ objectId: '0x6' }), undefined],
            },
          ],
        },
      ],
    });
  });

  it.each<[string, (checkpoint: GrpcTypes.Checkpoint) => object | undefined]>([
    ['sequenceNumber', (checkpoint) => checkpoint],
    ['digest', (checkpoint) => checkpoint],
    ['timestamp', ({ summary }) => summary],
    ['previousDigest', ({ summary }) => summary],
    ['digest', ({ transactions }) => transactions[0]],
    ['sender', ({ transactions }) => transactions[0]?.transaction],
    ['success', ({ transactions }) => transactions[0]?.effects?.status],
    ['address', ({ transactions }) => transactions[0]?.balanceChanges[0]],
    ['coinType', ({ transactions }) => transactions[0]?.balanceChanges[0]],
    ['amount', ({ transactions }) => transactions[0]?.balanceChanges[0]],
    ['eventType', ({ transactions }) => transactions[0]?.events?.events[0]],
    ['contents', ({ transactions }) => transactions[0]?.events?.events[0]],
    ['digest', ({ transactions }) => transactions[1]],
    ['kind', ({ transactions }) => transactions[1]?.transaction],
  ])('refuses a checkpoint that came without a %s', (field, partOf) => {
    const checkpoint = complete();
    const part = partOf(checkpoint) as Record<string, unknown>;
    expect(part[field]).toBeDefined();
    part[field] = undefined;
    expect(() => toSuiCheckpoint(checkpoint)).toThrow('The Sui checkpoint came without');
  });
});
