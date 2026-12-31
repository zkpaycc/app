import {
  AccountFilter,
  RegistryProvider,
  SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION,
} from '@app/chain';
import { createLogger } from '@app/domain';
import { generateKeyPairSigner, type Address } from '@solana/kit';
import { createRegistryClient } from '@zkpay/registry';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@zkpay/sdk/solana';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SubscribeRequestMessage } from '../../../../../libs/chain/src/families/yellowstone/messages.js';
import { eventually } from '../../../../../test/eventually.js';
import { lookupOf, watchedPayment } from '../../../../../test/payment-lookup.js';
import { withStatus } from '../../../../../test/registry.js';
import { SolanaChain } from '../../../../../test/solana/solana-chain.js';
import {
  SolanaVm,
  type Mint,
  type RpcTokenBalance,
  type RpcTransaction,
  type ZkpayDeposit,
} from '../../../../../test/solana/solana-vm.js';
import {
  startYellowstoneNode,
  type YellowstoneNode,
} from '../../../../../test/solana/yellowstone-node.js';
import type {
  AddressFeed,
  BlockAdapter,
  BlockData,
  BlockScanner,
} from '../../core/adapter.js';
import {
  BlockProcessor,
  type CandidateTransfer,
  type MatchedBlock,
} from '../../core/block-processor.js';
import type { PaymentLookup } from '../../core/watched-payments.js';
import { createSolanaAdapter } from './solana-adapter.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOL = `${NETWORK}/slip44:501`;

const watching = (...deposits: ZkpayDeposit[]): PaymentLookup =>
  lookupOf(...deposits.map(({ address }) => watchedPayment(NETWORK, address)));

const registry = new RegistryProvider();

const withTokenBalances =
  (change: Partial<RpcTokenBalance>) =>
  (tx: RpcTransaction): RpcTransaction => ({
    ...tx,
    meta: {
      ...tx.meta,
      postTokenBalances: tx.meta.postTokenBalances.map((balance) => ({ ...balance, ...change })),
    },
  });

describe('Solana adapter', () => {
  let vm: SolanaVm;
  let usdc: Mint;
  let deposit: ZkpayDeposit;
  let watched: ZkpayDeposit[];
  let chain: SolanaChain;
  let nextDigest = 1;

  const newWallet = async (): Promise<Address> => (await generateKeyPairSigner()).address;
  const newDeposit = async (): Promise<ZkpayDeposit> =>
    vm.deposit(await newWallet(), new Uint8Array(32).fill(nextDigest++));
  const tokenAsset = (mint: Mint): string => `${NETWORK}/token:${mint.address}`;
  const registryWithDepth = (depth: number, reorgWindow = Math.max(64, depth)) => {
    const snapshot = registry.client.getSnapshot();
    return createRegistryClient({
      ...snapshot,
      networks: snapshot.networks.map((network) =>
        network.caip2 === NETWORK
          ? { ...network, finality: { kind: 'depth', value: depth, reorgWindow } }
          : network,
      ),
    });
  };
  const newAdapter = (customRegistry = registry.client): BlockAdapter =>
    createSolanaAdapter({
      network: NETWORK,
      pool: chain.pool(),
      registry: customRegistry,
    });

  const matchBlock = (
    adapter: BlockAdapter,
    raw: BlockData,
    payments: PaymentLookup = watching(...watched),
    logger = createLogger('test', { sink: () => undefined }),
  ): Promise<MatchedBlock> =>
    new BlockProcessor({
      payments,
      isCanonicalReceivingAccount: adapter.isCanonicalReceivingAccount?.bind(adapter),
      logger,
    }).match(raw);

  async function scan(...transactions: RpcTransaction[]): Promise<MatchedBlock> {
    chain.addBlock(100, transactions);
    const adapter = newAdapter();
    return matchBlock(adapter, await adapter.scanner.readBlock(100n));
  }

  beforeAll(async () => {
    const program = registry.client.getSchemeDeployment(NETWORK, 'solana/1')?.anchor;
    if (program === undefined) throw new Error('The registry has no devnet deployment');
    vm = await SolanaVm.create(program);
    usdc = await vm.createMint();
    await vm.run([vm.createTokenAccount(vm.treasury, usdc)]);
  });

  beforeEach(async () => {
    deposit = await newDeposit();
    watched = [deposit];
    vm.fundWallet(deposit.destination);
    await vm.run([vm.createTokenAccount(deposit.destination, usdc)]);
    chain = await SolanaChain.start(NETWORK);
    chain.addBlock(99);
  });

  afterEach(() => {
    chain.stop();
  });

  describe('sweeps', () => {
    it('records a sweep of a watched deposit', async () => {
      await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));

      const { candidates, sweepFacts } = await scan(await vm.run([vm.sweepToken(deposit, usdc)]));

      expect(candidates).toEqual([]);
      expect(sweepFacts).toMatchObject([
        {
          kind: 'swept',
          source: `delta:${deposit.address}`,
          payment: { address: deposit.address },
          asset: tokenAsset(usdc),
          merchantAmount: 995_000n,
          feeAmount: 5_000n,
          feeTo: 'treasury',
          sweptBy: vm.payerAddress,
        },
      ]);
    });

    it('records payments that reach the merchant in the transaction that makes them', async () => {
      const tokenDeposit = await newDeposit();
      watched = [deposit, tokenDeposit];
      await vm.run(vm.payToken(vm.payerAddress, usdc, 5_000_000n));

      const { candidates, sweepFacts } = await scan(
        await vm.run([vm.transferSol(deposit.address, 2_000_000n), vm.sweepNative(deposit)]),
        await vm.run([
          vm.createTokenAccount(tokenDeposit.destination, usdc),
          vm.payTokenDirect(tokenDeposit, usdc, 1_000_000n),
        ]),
      );

      expect(candidates).toMatchObject([
        {
          payment: { address: deposit.address },
          asset: SOL,
          amount: 2_000_000n,
          method: 'delta',
        },
        {
          payment: { address: tokenDeposit.address },
          asset: tokenAsset(usdc),
          amount: 1_000_000n,
          method: 'delta',
        },
      ]);
      expect(sweepFacts).toMatchObject([
        {
          kind: 'swept',
          payment: { address: deposit.address },
          asset: SOL,
          merchantAmount: 1_990_000n,
          feeAmount: 10_000n,
          feeTo: 'treasury',
        },
        {
          kind: 'swept',
          payment: { address: tokenDeposit.address },
          asset: tokenAsset(usdc),
          merchantAmount: 995_000n,
          feeAmount: 5_000n,
          feeTo: 'treasury',
        },
      ]);
    });

    it('credits only the new payment when it takes along what an earlier one left', async () => {
      await vm.run([vm.transferSol(deposit.address, 1_000_000n)]);
      await vm.run(vm.payToken(deposit.address, usdc, 400_000n));
      await vm.run(vm.payToken(vm.payerAddress, usdc, 2_000_000n));

      const { candidates, sweepFacts } = await scan(
        await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          vm.sweepNative(deposit),
          vm.sweepToken(deposit, usdc),
          vm.payTokenDirect(deposit, usdc, 1_000_000n),
        ]),
      );

      expect(candidates).toMatchObject([
        { asset: SOL, amount: 2_000_000n },
        { asset: tokenAsset(usdc), amount: 1_000_000n },
      ]);
      expect(sweepFacts).toHaveLength(3);
    });

    it('ignores a forged sweep log', async () => {
      await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
      const real = await vm.run([vm.sweepToken(deposit, usdc)]);
      const bystander = await vm.run([vm.mention(vm.programId, deposit.address)]);

      const { candidates, sweepFacts } = await scan({
        ...bystander,
        meta: { ...bystander.meta, logMessages: real.meta.logMessages },
      });

      expect(candidates).toEqual([]);
      expect(sweepFacts).toEqual([]);
    });

    it('records a sweep whose logs were truncated', async () => {
      await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
      const memos = Array.from({ length: 45 }, () => vm.emptyMemo());
      const tx = await vm.run([...memos, vm.sweepToken(deposit, usdc)]);
      expect(tx.meta.logMessages).toContain('Log truncated');

      const { sweepFacts } = await scan(tx);

      expect(sweepFacts).toMatchObject([{ kind: 'swept', merchantAmount: 995_000n }]);
    });

    it('records both assets of one deposit under different keys', async () => {
      await vm.run([
        vm.transferSol(deposit.address, 2_000_000n),
        ...vm.payToken(deposit.address, usdc, 1_000_000n),
      ]);

      const { sweepFacts } = await scan(
        await vm.run([vm.sweepToken(deposit, usdc), vm.sweepNative(deposit)]),
      );

      expect(sweepFacts).toMatchObject([
        { source: `delta:${deposit.address}`, asset: tokenAsset(usdc), merchantAmount: 995_000n },
        { source: `delta:${deposit.address}:2`, asset: SOL, merchantAmount: 1_990_000n },
      ]);
    });

    it('records a deferral with the amount held', async () => {
      await vm.run([
        ...vm.payToken(deposit.address, usdc, 1_000_000n),
        vm.freeze(deposit.address, usdc),
      ]);

      const { candidates, sweepFacts } = await scan(await vm.run([vm.sweepToken(deposit, usdc)]));

      expect(candidates).toEqual([]);
      expect(sweepFacts).toMatchObject([
        {
          kind: 'deferred',
          source: `deferred:${deposit.address}`,
          asset: tokenAsset(usdc),
          merchantAmount: 1_000_000n,
          feeAmount: 0n,
        },
      ]);
    });

    describe('when the registry says that our program', () => {
      const readSweepsWith = async (status: string): Promise<MatchedBlock['sweepFacts']> => {
        await vm.run([vm.transferSol(deposit.address, 1_000_000n)]);
        chain.addBlock(100, [await vm.run([vm.sweepNative(deposit)])]);
        const adapter = createSolanaAdapter({
          network: NETWORK,
          pool: chain.pool(),
          registry: createRegistryClient(
            withStatus(registry.client.getSnapshot(), NETWORK, status),
          ),
        });
        const { sweepFacts } = await matchBlock(
          adapter,
          await adapter.scanner.readBlock(100n),
          watching(deposit),
        );
        return sweepFacts;
      };

      it('is only planned, are not looked for', async () => {
        expect(await readSweepsWith('planned')).toEqual([]);
        expect(chain.countRequests('getBlock')).toBe(1);
      });

      it.each(['issuance-closed', 'recovery-only'])('is %s, are still read', async (status) => {
        expect(await readSweepsWith(status)).toMatchObject([
          { kind: 'swept', payment: { address: deposit.address } },
        ]);
      });
    });

    it('ignores a sweep of a deposit nobody watches', async () => {
      const unwatched = await newDeposit();
      await vm.run([vm.transferSol(unwatched.address, 2_000_000n)]);

      const { sweepFacts } = await scan(await vm.run([vm.sweepNative(unwatched)]));

      expect(sweepFacts).toEqual([]);
    });
  });

  describe('payments', () => {
    const summary = (candidates: readonly CandidateTransfer[]): object[] =>
      candidates.map(({ source, asset, amount }) => ({ source, asset, amount }));

    it('credits SOL and any token without fetching the transaction', async () => {
      const { candidates } = await scan(
        await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
        ]),
      );

      expect(summary(candidates)).toEqual([
        { source: `delta:${deposit.address}`, asset: SOL, amount: 2_000_000n },
        {
          source: `delta:${vm.tokenAccount(deposit.address, usdc)}`,
          asset: tokenAsset(usdc),
          amount: 1_000_000n,
        },
      ]);
      expect(chain.countRequests('getBlock')).toBe(1);
    });

    it('credits a payment made next to a sweep of another deposit', async () => {
      const swept = await newDeposit();
      watched.push(swept);
      await vm.run([
        vm.createTokenAccount(swept.destination, usdc),
        ...vm.payToken(swept.address, usdc, 400_000n),
      ]);

      const { candidates, sweepFacts } = await scan(
        await vm.run([
          vm.sweepToken(swept, usdc),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
        ]),
      );

      expect(summary(candidates)).toEqual([
        {
          source: `delta:${vm.tokenAccount(deposit.address, usdc)}`,
          asset: tokenAsset(usdc),
          amount: 1_000_000n,
        },
      ]);
      expect(sweepFacts).toMatchObject([
        { payment: { address: swept.address }, merchantAmount: 398_000n },
      ]);
    });

    it('credits the full payment when it is swept in the same transaction', async () => {
      await vm.run([vm.transferSol(deposit.address, 1_000_000n)]);

      const { candidates, sweepFacts } = await scan(
        await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
          vm.sweepNative(deposit),
          vm.sweepToken(deposit, usdc),
        ]),
      );

      expect(candidates).toMatchObject([
        { asset: SOL, amount: 2_000_000n },
        { asset: tokenAsset(usdc), amount: 1_000_000n },
      ]);
      expect(sweepFacts).toHaveLength(2);
    });

    it('ignores a failed transaction', async () => {
      const wrongDeposit = { ...deposit, digest: new Uint8Array(32).fill(0xee) };
      const tx = await vm.runAny([
        vm.transferSol(deposit.address, 2_000_000n),
        vm.sweepNative(wrongDeposit),
      ]);
      expect(tx.meta.err).not.toBeNull();

      const { candidates, sweepFacts } = await scan(tx);

      expect(candidates).toEqual([]);
      expect(sweepFacts).toEqual([]);
    });
  });

  describe.each([
    ['SPL Token', TOKEN_PROGRAM_ID],
    ['Token-2022', TOKEN_2022_PROGRAM_ID],
  ])('with a mint of %s and another token account of the deposit', (_name, tokenProgram) => {
    let mint: Mint;
    let associated: Address;
    let other: Address;
    let warnings: object[];
    let adapter: BlockAdapter;
    let logger: ReturnType<typeof createLogger>;

    beforeEach(async () => {
      mint = await vm.createMint(tokenProgram);
      associated = vm.tokenAccount(deposit.address, mint);
      other = await vm.createOtherTokenAccount(deposit.address, mint);
      await vm.run([
        vm.createTokenAccount(vm.treasury, mint),
        vm.createTokenAccount(deposit.address, mint),
        vm.createTokenAccount(deposit.destination, mint),
      ]);
      warnings = [];
      logger = createLogger('test', {
        sink: (line) => warnings.push(JSON.parse(line) as object),
      }).child({ network: NETWORK });
      adapter = createSolanaAdapter({
        network: NETWORK,
        pool: chain.pool(),
        registry: registry.client,
      });
    });

    async function read(...transactions: RpcTransaction[]): Promise<MatchedBlock> {
      chain.rollBackTo(99);
      chain.addBlock(100, transactions);
      return matchBlock(adapter, await adapter.scanner.readBlock(100n), watching(deposit), logger);
    }

    it('credits only the associated account', async () => {
      const { candidates } = await read(
        await vm.run([
          vm.mintToAccount(other, mint, 700_000n),
          vm.mintTo(deposit.address, mint, 1_000_000n),
        ]),
      );

      expect(candidates).toMatchObject([
        { source: `delta:${associated}`, asset: tokenAsset(mint), amount: 1_000_000n },
      ]);
    });

    it('warns about money in the other account', async () => {
      const paid = await vm.run([vm.mintToAccount(other, mint, 700_000n)]);

      const { candidates } = await read(paid);

      expect(candidates).toEqual([]);
      expect(warnings).toMatchObject([
        {
          level: 'warn',
          message: 'monitor_other_token_account_paid',
          network: NETWORK,
          deposit: deposit.address,
          mint: mint.address,
          account: other,
          tx_hash: paid.transaction.signatures[0],
        },
      ]);
    });

    it('does not record a sweep of the other account', async () => {
      await vm.run([vm.mintToAccount(other, mint, 700_000n)]);

      const { candidates, sweepFacts } = await read(
        await vm.run([vm.sweepToken(deposit, mint, { account: other })]),
      );

      expect(candidates).toEqual([]);
      expect(sweepFacts).toEqual([]);
    });

    it('does not record that the other account is held', async () => {
      await vm.run([vm.mintToAccount(other, mint, 700_000n), vm.freezeAccount(other, mint)]);

      const { sweepFacts } = await read(
        await vm.run([vm.sweepToken(deposit, mint, { account: other })]),
      );

      expect(sweepFacts).toEqual([]);
    });

    it.each(['first', 'last'])(
      'records only the associated account when the other one is paid and swept %s',
      async (position) => {
        const sweeps = [
          vm.sweepToken(deposit, mint, { account: other }),
          vm.viaCpi(vm.sweepToken(deposit, mint)),
        ];
        const { candidates, sweepFacts } = await read(
          await vm.run([
            vm.mintToAccount(other, mint, 700_000n),
            vm.mintTo(deposit.address, mint, 1_000_000n),
            ...(position === 'first' ? sweeps : sweeps.reverse()),
          ]),
        );

        expect(candidates).toMatchObject([{ source: `delta:${associated}`, amount: 1_000_000n }]);
        expect(sweepFacts).toHaveLength(1);
        expect(sweepFacts).toMatchObject([
          { source: `delta:${deposit.address}`, merchantAmount: 995_000n, feeAmount: 5_000n },
        ]);
      },
    );

  });

  describe('when the node falls short', () => {
    const withMeta =
      (change: object) =>
      (tx: RpcTransaction): RpcTransaction => ({ ...tx, meta: { ...tx.meta, ...change } });
    const withoutInnerInstructions = withMeta({ innerInstructions: null });
    const withFirstAccount = ({ transaction, meta }: RpcTransaction): RpcTransaction => {
      const { message } = transaction;
      const accountKeys = message.accountKeys.slice(0, 1);
      return { transaction: { ...transaction, message: { ...message, accountKeys } }, meta };
    };
    let sweep: RpcTransaction;

    beforeEach(async () => {
      await vm.run([vm.transferSol(deposit.address, 1_000_000n)]);
      sweep = await vm.run([vm.transferSol(deposit.address, 2_000_000n), vm.sweepNative(deposit)]);
    });

    it('reads the sweeps next to a failed transaction that never ran', async () => {
      const mention = await vm.run([vm.mention(vm.programId)]);
      const failed = { ...mention, meta: { ...mention.meta, err: 'ProgramAccountNotFound' } };

      const { sweepFacts } = await scan(withoutInnerInstructions(failed), sweep);

      expect(sweepFacts).toMatchObject([{ kind: 'swept' }]);
    });

    it('reads the sweeps next to an incomplete transaction that cannot hold one', async () => {
      const other = await vm.run([vm.transferSol(await newWallet(), 1_000_000n)]);

      const { sweepFacts } = await scan(withoutInnerInstructions(other), sweep);

      expect(sweepFacts).toMatchObject([{ kind: 'swept' }]);
    });

    it('refuses a block whose sweeps it cannot read', async () => {
      chain.servesFullBlocks = false;
      await expect(scan(sweep)).rejects.toThrow();
    });

    it('refuses to read the sweeps from a block of another fork', async () => {
      chain.addBlock(100, [sweep]);
      const elsewhere = chain.snapshot();
      chain.rollBackTo(99);
      chain.answersFrom = ({ params }) =>
        (params[1] as { transactionDetails?: string }).transactionDetails === 'full'
          ? elsewhere
          : undefined;
      await expect(scan(sweep)).rejects.toThrow('The node has another block 100');
    });

    it('refuses a sweep transaction that came without its inner instructions', async () => {
      await expect(scan(withoutInnerInstructions(sweep))).rejects.toThrow(
        'Solana transaction has no inner instruction record',
      );
    });

    it.each(['transactions', 'blockTime'])(
      'refuses a block that came without its %s',
      async (field) => {
        chain.omittedField = field;
        await expect(scan(sweep)).rejects.toThrow(
          'Block 100 came without its time or transactions',
        );
      },
    );

    describe('and there is another one', () => {
      let next: SolanaChain;
      let adapter: BlockAdapter;
      let scanner: BlockScanner;

      beforeEach(async () => {
        next = await SolanaChain.start(NETWORK);
        next.addBlock(99);
        next.addBlock(100, [sweep]);
        const pool = chain.pool({ next });
        adapter = createSolanaAdapter({
          network: NETWORK,
          pool,
          registry: registry.client,
        });
        ({ scanner } = adapter);
      });

      afterEach(() => {
        next.stop();
      });

      it('asks it for a block that came without a part of a transaction', async () => {
        chain.addBlock(100, [withoutInnerInstructions(sweep)]);

        const { sweepFacts } = await matchBlock(
          adapter,
          await scanner.readBlock(100n),
          watching(deposit),
        );

        expect(sweepFacts).toMatchObject([{ kind: 'swept' }]);
      });

      it.each<[string, (tx: RpcTransaction) => RpcTransaction]>([
        ['no owner of a token balance', withTokenBalances({ owner: '' })],
        ['no token program of a token balance', withTokenBalances({ programId: '' })],
        ['a token balance of no account', withTokenBalances({ accountIndex: 200 })],
        ['no token balances', withMeta({ postTokenBalances: null })],
        ['only the first balance before it', withMeta({ preBalances: [1_000_000_000] })],
        ['only the first balance after it', withMeta({ postBalances: [1_000_000_000] })],
        ['only the first account', withFirstAccount],
      ])('asks it for a transaction that came with %s', async (_name, cut) => {
        await vm.run([vm.transferSol(deposit.address, 5_000_000n)]);
        const paid = await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
        ]);
        chain.addBlock(101, [cut(paid)]);
        next.addBlock(101, [paid]);

        const { candidates } = await matchBlock(
          adapter,
          await scanner.readBlock(101n),
          watching(deposit),
        );

        expect(candidates).toMatchObject([
          { asset: SOL, amount: 2_000_000n },
          { asset: tokenAsset(usdc), amount: 1_000_000n },
        ]);
      });

      it('asks it for the slots with a block when the first one knows none', async () => {
        expect(await scanner.listHeights?.(100n, 105n)).toEqual([100n]);
      });
    });

    it.each([100, 101])('refuses block 100 when it names %i as its parent', async (parentSlot) => {
      chain.wrongParentSlots.set(100, parentSlot);
      await expect(scan(sweep)).rejects.toThrow();
    });
  });

  it('has no streamer without a gRPC provider', () => {
    expect(newAdapter().streamer).toBeUndefined();
  });

  it('lists the slots that have a block', async () => {
    chain.addBlock(102);
    expect(await newAdapter().scanner.listHeights?.(98n, 105n)).toEqual([99n, 102n]);
  });

  describe('the hash of a final block', () => {
    const finalHash = async (slot: bigint): Promise<string | null> => {
      const { finality } = newAdapter();
      const chain = await finality.readFinalChain(0n, { headerAt: () => undefined });
      return chain.hashAt(slot);
    };

    beforeEach(() => {
      for (const slot of [100, 103, 104]) chain.addBlock(slot);
      chain.finalizedSlot = 103;
    });

    it('returns the hash of a final block with one request', async () => {
      expect(await finalHash(100n)).toBe('hash-100');
      expect(chain.requests).toMatchObject([
        { method: 'getSlot', params: [{ commitment: 'finalized' }] },
        {
          method: 'getBlock',
          params: [
            100,
            {
              commitment: 'finalized',
              encoding: 'json',
              transactionDetails: 'none',
              maxSupportedTransactionVersion: SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION,
            },
          ],
        },
      ]);
    });

    it('returns null for a slot the final chain skipped', async () => {
      expect(await finalHash(101n)).toBeNull();
    });

    it('takes the hash from the next block when the block itself cannot be read', async () => {
      chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 100;
      expect(await finalHash(100n)).toBe('hash-100');
    });

    it('throws when the block and the one after it name themselves as parents', async () => {
      chain.wrongParentSlots.set(100, 100).set(103, 103);
      await expect(finalHash(100n)).rejects.toThrow();
    });

    it('throws for a block that is not final yet', async () => {
      await expect(finalHash(104n)).rejects.toThrow();
    });

    it('throws when the next listed block leaves the slot open', async () => {
      chain.finalizedSlot = 104;
      chain.unlisted.add(103);
      chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 100;
      await expect(finalHash(100n)).rejects.toThrow();
    });

    it('uses confirmed commitment and confirmation depth under registry depth finality', async () => {
      const { finality } = newAdapter(registryWithDepth(2));
      const finalChain = await finality.readFinalChain(0n, { headerAt: () => undefined });

      expect(finalChain.height).toBe(102n);
      expect(await finalChain.hashAt(100n)).toBe('hash-100');
      expect(chain.requests).toMatchObject([
        { method: 'getSlot', params: [{ commitment: 'confirmed' }] },
        {
          method: 'getBlock',
          params: [100, { commitment: 'confirmed', transactionDetails: 'none' }],
        },
      ]);
    });

    it('returns -1n when slot is below registry depth', async () => {
      const { finality } = newAdapter(registryWithDepth(200, 256));
      const finalChain = await finality.readFinalChain(0n, { headerAt: () => undefined });

      expect(finalChain.height).toBe(-1n);
    });
  });

  describe('stream', () => {
    const LATER = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
    let node: YellowstoneNode;
    let adapter: BlockAdapter;
    let controller: AbortController;

    afterEach(async () => {
      adapter.close?.();
      await node.close();
    });

    async function open(slots: readonly number[]): Promise<YellowstoneNode> {
      node = await startYellowstoneNode(chain, slots);
      adapter = createSolanaAdapter({
        network: NETWORK,
        pool: chain.pool({ grpcUrl: node.url }),
        registry: registry.client,
      });
      return node;
    }

    async function readTo(last: number, addresses: AddressFeed = watching(deposit)): Promise<BlockData[]> {
      controller = new AbortController();
      const blocks: BlockData[] = [];
      await adapter.streamer?.stream({
        signal: controller.signal,
        addresses,
        resumeAfter: () => Promise.resolve(98n),
        onBlock(block) {
          blocks.push(block);
          if (block.header.number === BigInt(last)) controller.abort();
          return Promise.resolve();
        },
      });
      return blocks;
    }

    function withLaterPayment(): AddressFeed {
      const payments = watching(deposit);
      const createdAt = new Date(Date.now() - 30_000);
      return {
        addressPages: async function* (createdSince) {
          yield* payments.addressPages(createdSince);
          if (createdSince.getTime() > 0 && createdSince <= createdAt) yield [LATER];
        },
      };
    }

    function asksFor(request: SubscribeRequestMessage | undefined, addresses: string[]): boolean {
      const expected = new AccountFilter();
      for (const address of addresses) expected.add(address);
      const sent = Object.values(request?.transactions ?? {}).map(
        ({ cuckooAccountInclude }) => cuckooAccountInclude?.data ?? [],
      );
      return Buffer.concat(sent.map((data) => Buffer.from(data))).equals(
        Buffer.concat(expected.toMessages().map(({ data }) => data)),
      );
    }

    it('reads the same transfers and settlements from the stream as from getBlock', async () => {
      const other = await newDeposit();
      await vm.run([vm.transferSol(other.address, 5_000_000n)]);
      const failed = await vm.run([vm.transferSol(deposit.address, 7_000_000n)]);
      chain.addBlock(100, [
        await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
        ]),
        await vm.run([
          vm.transferSol(deposit.address, 3_000_000n),
          vm.sweepNative(deposit),
          vm.sweepToken(deposit, usdc),
          vm.sweepNative(other),
        ]),
        { ...failed, meta: { ...failed.meta, err: { InstructionError: [0, 'Custom'] } } },
      ]);
      chain.addBlock(103);
      await open([99, 100, 103]);

      const streamed = await readTo(103);
      const matchedStreamed = await Promise.all(
        streamed.map((block) => matchBlock(adapter, block, watching(deposit))),
      );

      expect(matchedStreamed[0]?.candidates).toHaveLength(3);
      expect(matchedStreamed[0]?.sweepFacts).toHaveLength(2);
      const polled = await Promise.all(
        [100n, 103n].map((slot) => newAdapter().scanner.readBlock(slot)),
      );
      expect(streamed).toEqual(polled);
    });

    it.each([
      [{ owner: '' }, 'does not name its owner or token program'],
      [{ programId: '' }, 'does not name its owner or token program'],
      [{ accountIndex: 200 }, 'has no account 200'],
    ])('ends when a token balance comes with %o', async (cut, reason) => {
      const paid = await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
      chain.addBlock(100, [withTokenBalances(cut)(paid)]);
      await open([99, 100]);

      await expect(readTo(100)).rejects.toThrow(reason);
    });

    it('asks for the sweep program and every deposit', async () => {
      const other = await newDeposit();
      chain.addBlock(100);
      const { requests } = await open([99, 100]);

      await readTo(100, watching(deposit, other));

      expect(asksFor(requests[0], [vm.programId, deposit.address, other.address])).toBe(true);
    });

    it('asks for a deposit registered while the stream is open, and distrusts the blocks until then', async () => {
      chain.addBlock(100);
      const { requests } = await open([99, 100]);
      const addresses = withLaterPayment();
      const blocks: BlockData[] = [];
      controller = new AbortController();
      const done = adapter.streamer?.stream({
        signal: controller.signal,
        addresses,
        resumeAfter: () => Promise.resolve(98n),
        onBlock(block) {
          blocks.push(block);
          return Promise.resolve();
        },
      });

      await eventually(() => {
        expect(requests).toHaveLength(2);
      });

      expect(asksFor(requests[1], [vm.programId, deposit.address, LATER])).toBe(true);
      expect(blocks[0]?.incomplete).toBe(true);
      controller.abort();
      await done;
    });

    it('loads the deposits again after that failed', async () => {
      chain.addBlock(100);
      const { requests } = await open([99, 100]);
      const broken: AddressFeed = {
        addressPages: () => {
          throw new Error('database is down');
        },
      };
      await expect(readTo(100, broken)).rejects.toThrow('database is down');

      expect(await readTo(100)).toHaveLength(1);
      expect(asksFor(requests[0], [vm.programId, deposit.address])).toBe(true);
    });
  });
});
