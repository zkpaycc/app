import { GrpcTypes } from '@mysten/sui/grpc';
import { describe, expect, it } from 'vitest';
import { providerAt } from '../../../../test/provider-at.js';
import { toSuiCheckpoint, toSuiExecution } from './sui-checkpoint.js';

const SENDER = `0x${'12'.repeat(32)}`;
const COIN = `0x${'0c'.repeat(32)}::usdc::USDC`;

const PROVIDER = providerAt('https://node.test');

const TIMESTAMP = { seconds: 1_798_000_000n, nanos: 0 };

type Checkpoint = Parameters<typeof GrpcTypes.Checkpoint.create>[0];

const complete = (): GrpcTypes.Checkpoint =>
  GrpcTypes.Checkpoint.create({
    sequenceNumber: 8n,
    digest: 'digest-8',
    summary: { previousDigest: 'digest-7', timestamp: TIMESTAMP },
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
    expect(toSuiCheckpoint(complete(), PROVIDER)).toEqual({
      providerName: 'node',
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
    expect(() => toSuiCheckpoint(checkpoint, PROVIDER)).toThrow('The Sui checkpoint came without');
  });

  describe('party-object (CONSENSUS_ADDRESS) coin exclusion', () => {
    const DEPOSIT = `0x${'aa'.repeat(32)}`;
    const OTHER_DEPOSIT = `0x${'bb'.repeat(32)}`;
    const FULL_SUI = `0x${'0'.repeat(63)}2::sui::SUI`;
    const SHORT_COIN_OBJ = `0x2::coin::Coin<0x2::sui::SUI>`;

    const checkpointWith = (
      transactions: NonNullable<Parameters<typeof GrpcTypes.Checkpoint.create>[0]['transactions']>,
      objects: NonNullable<Parameters<typeof GrpcTypes.Checkpoint.create>[0]['objects']>,
    ): GrpcTypes.Checkpoint =>
      GrpcTypes.Checkpoint.create({
        sequenceNumber: 12n,
        digest: 'digest-12',
        summary: { previousDigest: 'digest-11', timestamp: { seconds: 1_798_000_000n, nanos: 0 } },
        transactions,
        objects,
      });

    const partyObj = (
      owner: string,
      previousTransaction: string,
      balance: bigint,
      objectType = SHORT_COIN_OBJ,
    ) => ({
      owner: { kind: GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS, address: owner },
      objectType,
      balance,
      previousTransaction,
    });

    it('omits a pure party-object coin payment completely', () => {
      const result = toSuiCheckpoint(
        checkpointWith(
          [
            {
              digest: 'party-only',
              transaction: { sender: SENDER },
              effects: { status: { success: true } },
              balanceChanges: [{ address: DEPOSIT, coinType: FULL_SUI, amount: '7000' }],
            },
          ],
          { objects: [partyObj(DEPOSIT, 'party-only', 7_000n)] },
        ),
        PROVIDER,
      );

      expect(result.successful[0]?.balanceChanges).toEqual([]);
    });

    it('credits only the normal portion of a mixed party + normal + address-balance tx', () => {
      const result = toSuiCheckpoint(
        checkpointWith(
          [
            {
              digest: 'mixed',
              transaction: { sender: SENDER },
              effects: { status: { success: true } },
              balanceChanges: [{ address: DEPOSIT, coinType: FULL_SUI, amount: '15000' }],
            },
          ],
          {
            objects: [
              partyObj(DEPOSIT, 'mixed', 3_000n),
              partyObj(DEPOSIT, 'mixed', 4_000n),
              {
                owner: { kind: GrpcTypes.Owner_OwnerKind.ADDRESS, address: DEPOSIT },
                objectType: SHORT_COIN_OBJ,
                balance: 5_000n,
                previousTransaction: 'mixed',
              },
            ],
          },
        ),
        PROVIDER,
      );

      expect(result.successful[0]?.balanceChanges).toEqual([
        { address: DEPOSIT, coinType: FULL_SUI, amount: 8_000n },
      ]);
    });

    it('matches party objects to their own previousTransaction in a multi-tx checkpoint', () => {
      const result = toSuiCheckpoint(
        checkpointWith(
          [
            {
              digest: 'tx-party',
              transaction: { sender: SENDER },
              effects: { status: { success: true } },
              balanceChanges: [{ address: DEPOSIT, coinType: FULL_SUI, amount: '9000' }],
            },
            {
              digest: 'tx-normal',
              transaction: { sender: SENDER },
              effects: { status: { success: true } },
              balanceChanges: [{ address: DEPOSIT, coinType: FULL_SUI, amount: '5000' }],
            },
            {
              digest: 'tx-other',
              transaction: { sender: SENDER },
              effects: { status: { success: true } },
              balanceChanges: [{ address: OTHER_DEPOSIT, coinType: FULL_SUI, amount: '6000' }],
            },
          ],
          {
            objects: [
              partyObj(DEPOSIT, 'tx-party', 9_000n),
              partyObj(OTHER_DEPOSIT, 'tx-other', 2_000n),
            ],
          },
        ),
        PROVIDER,
      );

      expect(result.successful.map(({ digest, balanceChanges }) => ({ digest, balanceChanges }))).toEqual([
        { digest: 'tx-party', balanceChanges: [] },
        {
          digest: 'tx-normal',
          balanceChanges: [{ address: DEPOSIT, coinType: FULL_SUI, amount: 5_000n }],
        },
        {
          digest: 'tx-other',
          balanceChanges: [{ address: OTHER_DEPOSIT, coinType: FULL_SUI, amount: 4_000n }],
        },
      ]);
    });
  });
});

describe('toSuiExecution', () => {
  it('shows a transaction as its checkpoint does', () => {
    const { sequenceNumber, time, successful, denied } = toSuiCheckpoint(complete(), PROVIDER);

    const shown = complete().transactions.map((tx) =>
      toSuiExecution({ ...tx, checkpoint: sequenceNumber, timestamp: TIMESTAMP }),
    );

    expect(shown).toEqual([
      { sequenceNumber, time, successful, denied: [] },
      { sequenceNumber, time, successful: [], denied },
      { sequenceNumber, time, successful: [], denied: [] },
    ]);
  });

  it('shows nothing before a checkpoint holds the transaction', () => {
    expect(complete().transactions.map(toSuiExecution)).toEqual([null, null, null]);
  });

  describe('with party-object (CONSENSUS_ADDRESS) coins', () => {
    const DEPOSIT = `0x${'aa'.repeat(32)}`;
    const SUI = `0x${'0'.repeat(63)}2::sui::SUI`;
    const COIN_OBJECT = '0x2::coin::Coin<0x2::sui::SUI>';
    const OBJECT = `0x${'bb'.repeat(32)}`;
    const party = { kind: GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS, address: DEPOSIT };
    const normal = { kind: GrpcTypes.Owner_OwnerKind.ADDRESS, address: DEPOSIT };
    const becomesParty = { outputVersion: 2n, outputOwner: party };
    const becomesNormal = {
      inputVersion: 2n,
      inputOwner: party,
      outputVersion: 3n,
      outputOwner: normal,
    };

    it.each([
      ['leaves out money that only the sender controls', ['7000'], becomesParty, []],
      ['keeps the other part of the money', ['12000'], becomesParty, [5_000n]],
      ['shows a party coin that became a normal one', [], becomesNormal, [7_000n]],
    ])('%s', (_, reported, change, shown) => {
      const { transactions } = GrpcTypes.Checkpoint.create({
        transactions: [
          {
            checkpoint: 8n,
            timestamp: TIMESTAMP,
            digest: 'tx',
            transaction: { sender: SENDER },
            effects: {
              status: { success: true },
              changedObjects: [{ objectId: OBJECT, objectType: COIN_OBJECT, ...change }],
            },
            objects: {
              objects: [
                { objectId: OBJECT, version: 2n, objectType: COIN_OBJECT, balance: 7_000n },
              ],
            },
            balanceChanges: reported.map((amount) => ({
              address: DEPOSIT,
              coinType: SUI,
              amount,
            })),
          },
        ],
      });

      const [execution] = transactions.map(toSuiExecution);

      expect(execution?.successful[0]?.balanceChanges).toEqual(
        shown.map((amount) => ({ address: DEPOSIT, coinType: SUI, amount })),
      );
    });
  });
});
