import { RegistryProvider, RpcProviderPool, type CompanyAnswer } from '@app/chain';
import { createLogger } from '@app/domain';
import { bcs } from '@mysten/sui/bcs';
import type { GrpcTypes } from '@mysten/sui/grpc';
import { createRegistryClient, type RegistryClient } from '@zkpay/registry';
import { deriveSuiDepositRaw, formatSuiAddress } from '@zkpay/chains/sui';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collect } from '../../../../../test/collect.js';
import { lookupOf, watchedPayment } from '../../../../../test/payment-lookup.js';
import { providerAt } from '../../../../../test/provider-at.js';
import { withStatus } from '../../../../../test/registry.js';
import { SuiNode } from '../../../../../test/sui/sui-node.js';
import type { BlockAdapter, BlockData, TransactionView } from '../../core/adapter.js';
import { BlockProcessor, type MatchedMoves } from '../../core/block-processor.js';
import { createSuiAdapter } from './sui-adapter.js';
import { encodeSuiCoinCaip19 } from './sui-coin-type.js';

const SweptEvent = bcs.struct('Swept', {
  registry: bcs.Address,
  deposit: bcs.Address,
  destination: bcs.Address,
  digest: bcs.byteVector(),
  coinType: bcs.string(),
  merchantAmount: bcs.u64(),
  feeAmount: bcs.u64(),
});

const FeesCollectedEvent = bcs.struct('FeesCollected', {
  registry: bcs.Address,
  coinType: bcs.string(),
  amount: bcs.u64(),
});

type Transaction = Omit<Partial<GrpcTypes.ExecutedTransaction>, 'events' | 'balanceChanges'>;
type Input = Partial<GrpcTypes.Input>;

const NETWORK = 'sui:testnet';
const SUI = `0x${'2'.padStart(64, '0')}::sui::SUI`;
const USDC = `0x${'0c'.repeat(32)}::usdc::USDC`;
const SHA256_OF_SUI = 'd1a6a785429a70eac59684fbf88307fa5e1f8bf689b9a9124b8952bd9edb81f5';
const SHA256_OF_USDC = '91dad26de69628770a8cd4f6eab9768ab0cc0942c1ff4abee114840691337bd2';
const CLOCK = `0x${'6'.padStart(64, '0')}`;

const addressOf = (byte: number): string => formatSuiAddress(bytesOf(byte));
const bytesOf = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);

const SENDER = addressOf(0x12);
const REGISTRY = bytesOf(0xbb);
const PACKAGE = addressOf(0xaa);
const MERCHANT = bytesOf(0x33);
const DIGEST = bytesOf(0x44);
const DEPOSIT = formatSuiAddress(deriveSuiDepositRaw(REGISTRY, MERCHANT, DIGEST));
const OTHER_DEPOSIT = addressOf(0x55);

const { client } = new RegistryProvider();
const registry = createRegistryClient({
  ...client.getSnapshot(),
  schemeDeployments: client
    .getSnapshot()
    .schemeDeployments.filter(({ caip2 }) => caip2 === NETWORK)
    .map((deployment) => ({ ...deployment, packageId: PACKAGE })),
});

function sweptEvent(
  deposit: string,
  [merchantAmount, feeAmount]: readonly [number, number],
  packageId = PACKAGE,
): object {
  const value = SweptEvent.serialize({
    registry: formatSuiAddress(REGISTRY),
    deposit,
    destination: formatSuiAddress(MERCHANT),
    digest: DIGEST,
    coinType: USDC.slice(2),
    merchantAmount,
    feeAmount,
  }).toBytes();
  return { eventType: `${packageId}::deposit::Swept`, contents: { value } };
}

function feesCollectedEvent(amount: number, packageId = PACKAGE): object {
  const value = FeesCollectedEvent.serialize({
    registry: formatSuiAddress(REGISTRY),
    coinType: USDC.slice(2),
    amount,
  }).toBytes();
  return { eventType: `${packageId}::deposit::FeesCollected`, contents: { value } };
}

const gain = (address: string, coinType: string, amount: number): object => ({
  address,
  coinType,
  amount: String(amount),
});

const pure = (bytes: Uint8Array): Input => ({ pure: bytes });
const CONTRACT: Input = { objectId: formatSuiAddress(REGISTRY) };
const PAYMENT: readonly Input[] = [
  pure(MERCHANT),
  pure(bcs.byteVector().serialize(DIGEST).toBytes()),
];
const SWEEP_COINS = { name: 'sweep_coins', inputs: [CONTRACT, {}, ...PAYMENT] };
const SWEEP_BALANCE = {
  name: 'sweep_balance',
  inputs: [CONTRACT, { objectId: CLOCK }, ...PAYMENT],
};

interface Call {
  readonly name: string;
  readonly inputs: readonly Input[];
  readonly module?: string;
  readonly coinType?: string;
}

function calling(...calls: readonly Call[]): Transaction {
  const inputs = calls.flatMap((call) => call.inputs);
  let next = 0;
  const commands = calls.map(
    ({ name, module = `${PACKAGE}::deposit`, coinType = USDC, ...call }) => ({
      command: {
        oneofKind: 'moveCall',
        moveCall: {
          package: module.split('::')[0],
          module: module.split('::')[1],
          function: name,
          typeArguments: [coinType],
          arguments: call.inputs.map(() => ({ input: next++ })),
        },
      },
    }),
  );
  const programmableTransaction = { inputs, commands };
  return {
    transaction: {
      sender: SENDER,
      kind: { data: { oneofKind: 'programmableTransaction', programmableTransaction } },
    },
  } as unknown as Transaction;
}

const denied = (address: string | undefined, coinType = USDC): object => ({
  oneofKind: 'coinDenyListError',
  coinDenyListError: { address, coinType: coinType.slice(2) },
});

const failedWith = (errorDetails: object): Transaction =>
  ({ effects: { status: { success: false, error: { errorDetails } } } }) as unknown as Transaction;

describe('Sui adapter', () => {
  const payment = watchedPayment(NETWORK, DEPOSIT);
  const processor = new BlockProcessor({
    payments: lookupOf(payment),
    logger: createLogger('test', { sink: () => undefined }),
  });
  let node: SuiNode;
  let pool: RpcProviderPool;
  let adapter: BlockAdapter;

  beforeEach(async () => {
    node = await SuiNode.start();
    pool = new RpcProviderPool({
      network: NETWORK,
      providers: [providerAt(node.url, { transport: 'grpc' })],
    });
    adapter = createSuiAdapter({ network: NETWORK, pool, registry });
  });

  afterEach(async () => {
    adapter.close?.();
    await node.close();
  });

  interface Effects {
    readonly events?: readonly object[];
    readonly gains?: readonly object[];
  }

  async function read(transaction: Transaction, effects?: Effects): Promise<MatchedMoves> {
    const { header, transfers, settlements } = await readBlock(transaction, effects);
    expect(await view()).toEqual([
      {
        status: 'answered',
        value: {
          finalHeight: 8n,
          found: { height: 8n, time: header.time, transfers, settlements },
        },
      },
    ]);
    return processor.match({ transfers, settlements });
  }

  const view = (besides?: string): Promise<CompanyAnswer<TransactionView>[]> =>
    collect(adapter.scanner.viewTransaction({ txHash: 'tx', height: 8n, besides }));

  function readBlock(
    transaction: Transaction,
    { events = [], gains = [] }: Effects = {},
  ): Promise<BlockData> {
    node.addCheckpoint(8n, {
      transactions: [
        {
          digest: 'tx',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [...gains],
          events: { events: [...events] },
          ...transaction,
        },
      ],
    });
    return adapter.scanner.readBlock(8n);
  }

  it('credits what a deposit gained, and nobody else', async () => {
    const { candidates } = await read(
      {},
      {
        gains: [gain(DEPOSIT, SUI, 2_500_000_000), gain(DEPOSIT, USDC, -5), gain(SENDER, USDC, 5)],
      },
    );
    const { header } = await adapter.scanner.readBlock(8n);
    expect(header).toEqual({
      number: 8n,
      hash: 'digest-8',
      parentHash: 'digest-7',
      parentNumber: 7n,
      time: new Date(1_798_000_008_696),
    });
    expect(candidates).toEqual([
      {
        txHash: 'tx',
        source: `bal:${DEPOSIT}:${SHA256_OF_SUI}`,
        payment,
        from: `${NETWORK}:${SENDER}`,
        asset: `${NETWORK}/slip44:784`,
        amount: 2_500_000_000n,
      },
    ]);
  });

  it('credits nothing from a failed transaction', async () => {
    const failed = failedWith({ oneofKind: undefined });
    const { candidates } = await read(failed, { gains: [gain(DEPOSIT, SUI, 5)] });
    expect(candidates).toEqual([]);
  });

  describe('sweeps', () => {
    it('records what each party got, and no payment', async () => {
      const { candidates, sweepFacts } = await read(
        {},
        {
          gains: [gain(DEPOSIT, USDC, -1_000), gain(formatSuiAddress(MERCHANT), USDC, 995)],
          events: [sweptEvent(OTHER_DEPOSIT, [1, 1]), sweptEvent(DEPOSIT, [995, 5])],
        },
      );
      expect(candidates).toEqual([]);
      expect(sweepFacts).toEqual([
        {
          txHash: 'tx',
          source: 'event:1',
          payment,
          asset: encodeSuiCoinCaip19(NETWORK, USDC),
          kind: 'swept',
          merchantAmount: 995n,
          feeAmount: 5n,
          sweptBy: `${NETWORK}:${SENDER}`,
        },
      ]);
    });

    it.each([
      ['of another deposit', [gain(DEPOSIT, USDC, 7)], sweptEvent(OTHER_DEPOSIT, [995, 5]), 7n],
      ['of the same deposit', [gain(DEPOSIT, USDC, -993)], sweptEvent(DEPOSIT, [995, 5]), 7n],
      ['of the same size', [], sweptEvent(DEPOSIT, [995, 5]), 1_000n],
    ])('credits in full a payment made next to a sweep %s', async (_, gains, event, amount) => {
      const { candidates } = await read({}, { gains, events: [event] });
      expect(candidates).toMatchObject([{ payment, amount }]);
    });

    describe('when the registry says that our package', () => {
      const readSweepsWith = async (status: string): Promise<MatchedMoves['sweepFacts']> => {
        adapter = createSuiAdapter({
          network: NETWORK,
          pool,
          registry: createRegistryClient(withStatus(registry.getSnapshot(), NETWORK, status)),
        });
        const { sweepFacts } = await read({}, { events: [sweptEvent(DEPOSIT, [995, 5])] });
        return sweepFacts;
      };

      it('is only planned, are not looked for', async () => {
        expect(await readSweepsWith('planned')).toEqual([]);
      });

      it.each(['issuance-closed', 'recovery-only'])('is %s, are still read', async (status) => {
        expect(await readSweepsWith(status)).toMatchObject([{ kind: 'swept', payment }]);
      });
    });

    it('ignores an event of another package', async () => {
      const event = sweptEvent(DEPOSIT, [995, 5], SENDER);
      const { candidates, sweepFacts } = await read({}, { events: [event] });
      expect(candidates).toEqual([]);
      expect(sweepFacts).toEqual([]);
    });

    it('reads Swept and refused payouts from an unlisted second Registry of the same package', async () => {
      const SECOND_REGISTRY = bytesOf(0xcc);
      const SECOND_DEPOSIT = formatSuiAddress(deriveSuiDepositRaw(SECOND_REGISTRY, MERCHANT, DIGEST));
      const secondPayment = watchedPayment(NETWORK, SECOND_DEPOSIT);
      const multiProcessor = new BlockProcessor({
        payments: lookupOf(payment, secondPayment),
        logger: createLogger('test', { sink: () => undefined }),
      });

      const swept = SweptEvent.serialize({
        registry: formatSuiAddress(SECOND_REGISTRY),
        deposit: SECOND_DEPOSIT,
        destination: formatSuiAddress(MERCHANT),
        digest: DIGEST,
        coinType: USDC.slice(2),
        merchantAmount: 995,
        feeAmount: 5,
      }).toBytes();
      const sweptBlock = await readBlock({}, {
        gains: [gain(SECOND_DEPOSIT, USDC, -1_000)],
        events: [{ eventType: `${PACKAGE}::deposit::Swept`, contents: { value: swept } }],
      });
      expect((await multiProcessor.match(sweptBlock)).sweepFacts).toMatchObject([
        { payment: secondPayment, kind: 'swept', merchantAmount: 995n, feeAmount: 5n },
      ]);

      const refusedBlock = await readBlock({
        ...calling({
          name: 'sweep_coins',
          inputs: [{ objectId: formatSuiAddress(SECOND_REGISTRY) }, {}, ...PAYMENT],
        }),
        ...failedWith(denied(formatSuiAddress(SECOND_REGISTRY))),
      });
      expect((await multiProcessor.match(refusedBlock)).sweepFacts).toMatchObject([
        { payment: secondPayment, kind: 'deferred' },
      ]);
    });
  });

  describe('refused payouts', () => {
    it.each([
      ['the merchant', formatSuiAddress(MERCHANT)],
      ['the deposit', DEPOSIT],
      ['the `Registry`, which keeps the fee', formatSuiAddress(REGISTRY)],
      ['everybody', undefined],
    ])('are recorded once when the issuer blocks %s', async (_, address) => {
      const { sweepFacts } = await read({
        ...calling(SWEEP_COINS, SWEEP_BALANCE),
        ...failedWith(denied(address)),
      });
      expect(sweepFacts).toEqual([
        {
          txHash: 'tx',
          source: `failed:${DEPOSIT}:${SHA256_OF_USDC}`,
          payment,
          asset: encodeSuiCoinCaip19(NETWORK, USDC),
          kind: 'deferred',
          merchantAmount: 0n,
          feeAmount: 0n,
          sweptBy: `${NETWORK}:${SENDER}`,
        },
      ]);
    });

    it.each([
      ['the coins', SWEEP_COINS],
      ['the address balance', SWEEP_BALANCE],
    ])('are read from a sweep of %s alone', async (_, call) => {
      const { sweepFacts } = await read({ ...calling(call), ...failedWith(denied(DEPOSIT)) });
      expect(sweepFacts).toHaveLength(1);
    });

    const replacing = (position: number, input: Input): Call => ({
      ...SWEEP_COINS,
      inputs: SWEEP_COINS.inputs.with(position, input),
    });

    it.each([
      ['somebody else is blocked', SWEEP_COINS, denied(SENDER)],
      ['the issuer of another coin blocks', SWEEP_COINS, denied(undefined, SUI)],
      ['the sweep ran out of gas', SWEEP_COINS, { oneofKind: undefined }],
      [
        'somebody else took the money first',
        SWEEP_COINS,
        { oneofKind: 'abort', abort: { abortCode: 3n, location: { module: 'transfer' } } },
      ],
      ['another module was called', { ...SWEEP_COINS, module: `${PACKAGE}::other` }],
      ['another package was called', { ...SWEEP_COINS, module: `${SENDER}::deposit` }],
      ['another function was called', { ...SWEEP_COINS, name: 'collect_fees' }],
      ['another coin was swept', { ...SWEEP_COINS, coinType: SUI }],
      ['another registry was named', replacing(0, { objectId: SENDER })],
      ['another merchant was named', replacing(2, pure(bytesOf(0x34)))],
      ['another digest was named', replacing(3, pure(Uint8Array.of(32, ...bytesOf(0x45))))],
      ['the merchant came from another call', replacing(2, {})],
    ])('are not assumed when %s', async (_, call, error = denied(undefined)) => {
      const { sweepFacts } = await read({ ...calling(call), ...failedWith(error) });
      expect(sweepFacts).toEqual([]);
    });
  });

  it('tells who collected the fees of our package, and of no other', async () => {
    const events = [feesCollectedEvent(7), feesCollectedEvent(9, SENDER)];
    const { feeCollections } = await readBlock({}, { events });
    expect(feeCollections).toEqual([
      {
        txHash: 'tx',
        asset: encodeSuiCoinCaip19(NETWORK, USDC),
        amount: 7n,
        collectedBy: SENDER,
      },
    ]);
  });

  describe('with a second node', () => {
    let second: SuiNode;

    beforeEach(async () => {
      await readBlock({}, { gains: [gain(DEPOSIT, SUI, 5)] });
      second = await SuiNode.start();
      useNodes(registry);
    });

    afterEach(async () => {
      await second.close();
    });

    function useNodes(client: RegistryClient): void {
      const providers = [node, second].map(({ url }, index) =>
        providerAt(url, { name: `node ${String(index)}`, transport: 'grpc' }),
      );
      adapter.close?.();
      adapter = createSuiAdapter({
        network: NETWORK,
        pool: new RpcProviderPool({ network: NETWORK, providers }),
        registry: client,
      });
    }

    it('takes the highest checkpoint that any of them names for final', async () => {
      second.addCheckpoint(10n);

      expect(await adapter.scanner.finalHeight()).toBe(10n);
    });

    it('stays as far below it as the registry asks for', async () => {
      second.addCheckpoint(10n);
      const snapshot = registry.getSnapshot();
      const finality = { kind: 'depth', value: 2, reorgWindow: 32 } as const;
      useNodes(
        createRegistryClient({
          ...snapshot,
          networks: snapshot.networks.map((network) =>
            network.caip2 === NETWORK ? { ...network, finality } : network,
          ),
        }),
      );

      expect(await adapter.scanner.finalHeight()).toBe(8n);
      expect(await view('node 1')).toMatchObject([{ value: { finalHeight: 6n } }]);
    });

    it('looks a transaction up at every company but the one that the caller has heard', async () => {
      second.addCheckpoint(7n);
      const notFound = { value: { finalHeight: 7n, found: null } };

      expect(await view()).toMatchObject([{ value: { found: { height: 8n } } }, notFound]);
      expect(await view('node 0')).toMatchObject([notFound]);
    });

    it('does not count one that stands still', async () => {
      node.secondsBehind = 130;

      const [answer] = await view('node 1');

      expect(answer).toMatchObject({
        status: 'failed',
        reason: { message: expect.stringContaining('The newest block of the node is 13') as string },
      });
    });
  });

  it('delivers the checkpoints of the live stream', async () => {
    node.addCheckpoint(7n);
    node.addCheckpoint(8n);
    const blocks: BlockData[] = [];

    await adapter.streamer?.stream({
      signal: new AbortController().signal,
      addresses: lookupOf(),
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
  });
});
