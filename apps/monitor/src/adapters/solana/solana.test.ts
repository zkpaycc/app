import { AccountFilter, RegistryProvider, type CompanyAnswer } from '@app/chain';
import { createLogger } from '@app/domain';
import { generateKeyPairSigner, type Address } from '@solana/kit';
import { createRegistryClient } from '@zkpay/registry';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@zkpay/chains/solana';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SubscribeRequestMessage } from '../../../../../libs/chain/src/families/yellowstone/messages.js';
import { collect } from '../../../../../test/collect.js';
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
  BlockMoves,
  BlockScanner,
  TransactionView,
} from '../../core/adapter.js';
import {
  BlockProcessor,
  type CandidateTransfer,
  type MatchedMoves,
} from '../../core/block-processor.js';
import type { PaymentLookup } from '../../core/watched-payments.js';
import { MAX_TRANSACTION_VERSION } from './solana-rpc.js';
import { createSolanaAdapter } from './solana-adapter.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOL = `${NETWORK}/slip44:501`;

const watching = (...deposits: ZkpayDeposit[]): PaymentLookup =>
  lookupOf(...deposits.map(({ address }) => watchedPayment(NETWORK, address)));

const registry = new RegistryProvider();

function signatureOf({ transaction: { signatures } }: RpcTransaction): string {
  const [signature] = signatures;
  if (signature === undefined) throw new Error('The transaction has no signature');
  return signature;
}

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
  ): Promise<MatchedMoves> =>
    new BlockProcessor({
      payments,
      isCanonicalReceivingAccount: adapter.isCanonicalReceivingAccount?.bind(adapter),
      logger,
    }).match(raw);

  async function scan(...transactions: RpcTransaction[]): Promise<MatchedMoves> {
    chain.addBlock(100, transactions);
    const adapter = newAdapter();
    const block = await adapter.scanner.readBlock(100n);
    expect(await lookUp(adapter.scanner, transactions)).toEqual({
      transfers: block.transfers,
      settlements: block.settlements,
    });
    return matchBlock(adapter, block);
  }

  async function lookUp(
    scanner: BlockScanner,
    transactions: readonly RpcTransaction[],
  ): Promise<BlockMoves> {
    const views = await Promise.all(transactions.map((tx) => view(scanner, tx)));
    const found = views.flat().map((answer) => {
      if (answer.status !== 'answered') throw answer.reason;
      return answer.value.found;
    });
    return {
      transfers: found.flatMap((moves) => moves?.transfers ?? []),
      settlements: found.flatMap((moves) => moves?.settlements ?? []),
    };
  }

  const view = (
    scanner: BlockScanner,
    tx: RpcTransaction,
    besides?: string,
  ): Promise<CompanyAnswer<TransactionView>[]> =>
    collect(scanner.viewTransaction({ txHash: signatureOf(tx), height: 100n, besides }));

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
          sweptBy: `${NETWORK}:${vm.payerAddress}`,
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
        },
        {
          payment: { address: tokenDeposit.address },
          asset: tokenAsset(usdc),
          amount: 1_000_000n,
        },
      ]);
      expect(sweepFacts).toMatchObject([
        {
          kind: 'swept',
          payment: { address: deposit.address },
          asset: SOL,
          merchantAmount: 1_990_000n,
          feeAmount: 10_000n,
        },
        {
          kind: 'swept',
          payment: { address: tokenDeposit.address },
          asset: tokenAsset(usdc),
          merchantAmount: 995_000n,
          feeAmount: 5_000n,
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
      const readSweepsWith = async (status: string): Promise<MatchedMoves['sweepFacts']> => {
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

    async function read(...transactions: RpcTransaction[]): Promise<MatchedMoves> {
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

      it('reads all of a block with a sweep from the one that sends it in full', async () => {
        const invented = await vm.run([vm.transferSol(deposit.address, 9_000_000n)]);
        chain.addBlock(100, [sweep, invented]);
        chain.servesFullBlocks = false;

        const { providerName, transfers } = await scanner.readBlock(100n);

        expect(providerName).toBe('next');
        expect(transfers.map(({ txHash }) => txHash)).not.toContain(signatureOf(invented));
        expect(next.requests).toMatchObject([
          {
            method: 'getBlock',
            params: [
              100,
              {
                commitment: 'confirmed',
                transactionDetails: 'full',
                maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION,
              },
            ],
          },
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

  describe('looking a transaction up', () => {
    let paid: RpcTransaction;

    beforeEach(async () => {
      paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      chain.addBlock(100, [paid]);
      chain.addBlock(101);
      chain.finalizedSlot = 99;
    });

    it('shows its slot, its time and the newest final slot', async () => {
      const { scanner } = newAdapter();
      const { header, transfers, settlements } = await scanner.readBlock(100n);
      chain.requests.length = 0;

      expect(await view(scanner, paid)).toEqual([
        {
          status: 'answered',
          value: {
            finalHeight: 99n,
            found: { height: 100n, time: header.time, transfers, settlements },
          },
        },
      ]);
      expect(chain.requests).toMatchObject([
        {
          method: 'getTransaction',
          params: [
            signatureOf(paid),
            {
              commitment: 'confirmed',
              maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION,
            },
          ],
        },
        { method: 'getAccountInfo', params: [expect.any(String), { commitment: 'finalized' }] },
      ]);
    });

    it('counts the final slot by the depth that the registry asks for', async () => {
      const { scanner } = newAdapter(registryWithDepth(20));

      expect(await view(scanner, paid)).toMatchObject([{ value: { finalHeight: 81n } }]);
    });

    it('shows no money of a transaction that failed', async () => {
      const failed = { ...paid, meta: { ...paid.meta, err: { InstructionError: [0, 'Custom'] } } };
      chain.rollBackTo(99);
      chain.addBlock(100, [failed]);

      expect(await view(newAdapter().scanner, paid)).toMatchObject([
        { value: { found: { height: 100n, transfers: [], settlements: [] } } },
      ]);
    });

    it('does not count a node that stands still', async () => {
      chain.secondsBehind = 130;

      const [answer] = await view(newAdapter().scanner, paid);

      expect(answer).toMatchObject({
        status: 'failed',
        reason: { message: expect.stringContaining('The newest block of the node is 13') as string },
      });
    });

    it('asks every company but the one that the caller has heard', async () => {
      const next = await SolanaChain.start(NETWORK);
      next.addBlock(99);
      const { scanner } = createSolanaAdapter({
        network: NETWORK,
        pool: chain.pool({ next }),
        registry: registry.client,
      });

      expect(await view(scanner, paid)).toMatchObject([
        { value: { found: { height: 100n } } },
        { value: { found: null } },
      ]);
      expect(await view(scanner, paid, 'next')).toMatchObject([
        { value: { found: { height: 100n } } },
      ]);
      next.stop();
    });
  });

  describe('what is final', () => {
    beforeEach(() => {
      for (const slot of [100, 103, 104]) chain.addBlock(slot);
      chain.finalizedSlot = 103;
    });

    it('is the newest finalized slot', async () => {
      expect(await newAdapter().scanner.finalHeight()).toBe(103n);
    });

    it('is the highest that any node names', async () => {
      const next = await SolanaChain.start(NETWORK);
      next.finalizedSlot = 110;
      const { scanner } = createSolanaAdapter({
        network: NETWORK,
        pool: chain.pool({ next }),
        registry: registry.client,
      });

      expect(await scanner.finalHeight()).toBe(110n);
      next.stop();
    });

    it('is a number of slots below the newest when the registry asks for a depth', async () => {
      expect(await newAdapter(registryWithDepth(2)).scanner.finalHeight()).toBe(102n);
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
      expect(streamed).toEqual(polled.map((block) => ({ ...block, providerName: 'grpc' })));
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
