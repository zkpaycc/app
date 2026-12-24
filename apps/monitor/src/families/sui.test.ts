import {
  RegistryProvider,
  RpcProviderPool,
  normalizeSuiCheckpointProto,
  type SuiCheckpointClient,
  type SuiNormalizedCheckpoint,
  type SuiNormalizedTransaction,
} from '@app/chain';
import { GrpcTypes } from '@mysten/sui/grpc';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { afterEach, describe, expect, it } from 'vitest';
import {
  finishResponse,
  grpcFrame,
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../../../../test/grpc-server.js';
import { lookupOf, watchedPayment } from '../../../../test/payment-lookup.js';
import type { ScannedBlock } from './adapter.js';
import { encodeSuiCoinCaip19 } from './sui-records.js';
import { createSuiAdapter } from './sui.js';

const NETWORK = 'sui:mainnet';
const PACKAGE = `0x${'aa'.repeat(32)}`;
const DEPOSIT = `0x${'55'.repeat(32)}`;
const SENDER = `0x${'12'.repeat(32)}`;
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const SUI = '0x2::sui::SUI';

const snapshot = getSnapshot();
const registry = createRegistryClient({
  ...snapshot,
  schemeDeployments: [
    ...snapshot.schemeDeployments.filter(({ caip2 }) => caip2 !== NETWORK),
    {
      caip2: NETWORK,
      scheme: 'sui/1',
      status: 'active',
      anchor: `0x${'bb'.repeat(32)}`,
      packageId: PACKAGE,
      deployTx: '11111111111111111111111111111111',
      deployBlock: 1,
      treasury: `0x${'99'.repeat(32)}`,
    },
  ],
});

function poolOf(url: string): RpcProviderPool {
  const capabilities = { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 };
  return new RpcProviderPool({
    network: NETWORK,
    providers: [{ name: 'local', url, transport: 'grpc', capabilities }],
  });
}

describe('Sui readBlock', () => {
  const payment = watchedPayment(NETWORK, DEPOSIT);

  function read(checkpoint: SuiNormalizedCheckpoint | null): Promise<ScannedBlock> {
    const grpcClient: SuiCheckpointClient = {
      getLatestCheckpointHeight: () => Promise.resolve(8n),
      getCheckpoint: () => Promise.resolve(checkpoint),
    };
    const pool = poolOf('http://127.0.0.1:1');
    const adapter = createSuiAdapter({ network: NETWORK, pool, registry, grpcClient });
    return adapter.scanner.readBlock(8n, lookupOf(payment));
  }

  const readTransaction = (tx: Partial<SuiNormalizedTransaction>): Promise<ScannedBlock> =>
    read({
      sequenceNumber: 8n,
      digest: 'digest-8',
      previousDigest: 'digest-7',
      time: new Date(0),
      transactions: [
        { digest: 'tx', sender: SENDER, succeeded: true, balanceChanges: [], events: [], ...tx },
      ],
    });

  it('credits what a deposit gained, and nobody else', async () => {
    const { header, candidates } = await readTransaction({
      balanceChanges: [
        { address: DEPOSIT, coinType: SUI, amount: '2500000000' },
        { address: DEPOSIT, coinType: USDC, amount: '-5' },
        { address: SENDER, coinType: USDC, amount: '5' },
      ],
    });
    expect(header).toMatchObject({ number: 8n, hash: 'digest-8', parentHash: 'digest-7' });
    expect(candidates).toEqual([
      {
        txHash: 'tx',
        source: `bal:${DEPOSIT}:${SUI}`,
        payment,
        from: `${NETWORK}:${SENDER}`,
        asset: `${NETWORK}/slip44:784`,
        amount: 2_500_000_000n,
        internal: false,
        method: 'bal',
      },
    ]);
  });

  it('reads a sweep, and tells what it moved from a payment', async () => {
    const { candidates, sweepFacts } = await readTransaction({
      balanceChanges: [{ address: DEPOSIT, coinType: USDC, amount: '1' }],
      events: [
        { eventType: '0x1::other::Event' },
        {
          eventType: `${PACKAGE}::deposit::Swept`,
          parsedJson: {
            deposit: DEPOSIT,
            coin_type: USDC,
            merchant_amount: '995',
            fee_amount: '5',
          },
        },
      ],
    });
    expect(candidates).toMatchObject([{ internal: true }]);
    expect(sweepFacts).toMatchObject([
      {
        source: 'event:1',
        payment,
        asset: encodeSuiCoinCaip19(NETWORK, USDC),
        kind: 'swept',
        merchantAmount: 995n,
        feeAmount: 5n,
        feeTo: 'treasury',
      },
    ]);
  });

  it('ignores a sweep event of another package', async () => {
    const { sweepFacts } = await readTransaction({
      events: [{ eventType: `${SENDER}::deposit::Swept`, parsedJson: { deposit: DEPOSIT } }],
    });
    expect(sweepFacts).toEqual([]);
  });

  it('credits nothing from a failed transaction', async () => {
    const { candidates } = await readTransaction({
      succeeded: false,
      balanceChanges: [{ address: DEPOSIT, coinType: SUI, amount: '5' }],
    });
    expect(candidates).toEqual([]);
  });

  it.each([
    ['holds a payout the chain refused', 'deny_list', 1n, 1],
    ['ignores a sweep that found the funds gone', 'funds_accumulator', 5n, 0],
  ])('%s', async (_, module, abortCode, count) => {
    const moveCall = {
      package: PACKAGE,
      module: 'deposit',
      function: 'sweep_coins',
      typeArguments: [USDC],
      arguments: [{ input: 0 }],
    };
    const command = { command: { oneofKind: 'moveCall' as const, moveCall } };
    const programmableTransaction = {
      inputs: [{ pure: Uint8Array.from([32, ...payment.digest]) }],
      commands: [command, command],
    };
    const errorDetails = {
      oneofKind: 'abort' as const,
      abort: { abortCode, location: { module } },
    };
    const checkpoint = GrpcTypes.Checkpoint.create({
      sequenceNumber: 8n,
      digest: 'digest-8',
      summary: { previousDigest: 'digest-7' },
      transactions: [
        {
          digest: 'failed',
          transaction: {
            sender: SENDER,
            kind: { data: { oneofKind: 'programmableTransaction', programmableTransaction } },
          },
          effects: { status: { success: false, error: { errorDetails } } },
        },
      ],
    });

    const { sweepFacts } = await read(normalizeSuiCheckpointProto(checkpoint));

    expect(sweepFacts).toHaveLength(count);
    if (count > 0) {
      expect(sweepFacts).toMatchObject([
        { kind: 'deferred', source: `failed:${DEPOSIT}:${USDC}`, payment, merchantAmount: 0n },
      ]);
    }
  });

  it('refuses a checkpoint no node has', async () => {
    await expect(read(null)).rejects.toThrow('No node has Sui checkpoint 8');
  });
});

describe('encodeSuiCoinCaip19', () => {
  const full = (address: string): string => `0x${address.padStart(64, '0')}`;
  const coin = (type: string): string => `${NETWORK}/coin:${encodeURIComponent(type)}`;

  it.each([
    [SUI, `${NETWORK}/slip44:784`],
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

describe('Sui stream', () => {
  let server: GrpcTestServer | undefined;

  afterEach(async () => {
    await server?.close();
  });

  it('delivers the checkpoints of the live stream', async () => {
    server = await startGrpcServer();
    server.handle = (stream) => {
      startResponse(stream);
      for (const sequenceNumber of [7n, 8n]) {
        const response = GrpcTypes.SubscribeCheckpointsResponse.create({
          cursor: sequenceNumber,
          checkpoint: {
            sequenceNumber,
            digest: `digest-${String(sequenceNumber)}`,
            summary: { previousDigest: `digest-${String(sequenceNumber - 1n)}` },
          },
        });
        stream.write(grpcFrame(GrpcTypes.SubscribeCheckpointsResponse.toBinary(response)));
      }
      finishResponse(stream, 0);
    };
    const adapter = createSuiAdapter({
      network: NETWORK,
      pool: poolOf(server.url),
      registry: new RegistryProvider({ nodeEnv: 'test' }).client,
    });
    const blocks: ScannedBlock[] = [];

    await adapter.streamer?.stream({
      signal: new AbortController().signal,
      payments: lookupOf(),
      resumeAfter: () => Promise.resolve(undefined),
      onBlock(block) {
        blocks.push(block);
        return Promise.resolve();
      },
    });

    expect(blocks.map(({ header }) => header)).toMatchObject([
      { number: 7n, hash: 'digest-7', parentHash: 'digest-6' },
      { number: 8n, hash: 'digest-8', parentHash: 'digest-7' },
    ]);
    adapter.close?.();
  });
});
