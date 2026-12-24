import { AccountFilter, RegistryProvider } from '@app/chain';
import { createLogger } from '@app/domain';
import { generateKeyPairSigner, type Address } from '@solana/kit';
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  decodeSolanaPubkeyRaw,
} from '@zkpay/family-solana';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SolanaChain,
  repeatTransaction,
  withSignature,
} from '../../../../test/solana/solana-chain.js';
import {
  SolanaVm,
  type Mint,
  type RpcTransaction,
  type ZkpayDeposit,
} from '../../../../test/solana/solana-vm.js';
import type { SubscribeRequestMessage } from '../../../../libs/chain/src/families/yellowstone/messages.js';
import {
  startYellowstoneNode,
  type YellowstoneNode,
} from '../../../../test/solana/yellowstone-node.js';
import {
  UnreadBlockError,
  type CandidateTransfer,
  type ScannedBlock,
  type StreamedBlock,
  type WatchedAddressFeed,
  type WatchedDeposit,
  type WatchSet,
} from './adapter.js';
import { SolanaMonitorAdapter } from './solana.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOL = `${NETWORK}/slip44:501`;

function watching(...deposits: ZkpayDeposit[]): WatchSet {
  const byAddress = new Map(
    deposits.map((deposit): [string, WatchedDeposit] => [
      deposit.address,
      {
        digest: Buffer.from(deposit.digest),
        family: 'solana',
        network: NETWORK,
        deposit: deposit.address,
        depositBytes: Buffer.from(decodeSolanaPubkeyRaw(deposit.address)),
        asset: SOL,
        createdAt: new Date(0),
      },
    ]),
  );
  return {
    mayContain: (address) => byAddress.has(address),
    lookup: (address) => byAddress.get(address),
    resolve: (address) => Promise.resolve(byAddress.get(address)),
    isEmpty: () => byAddress.size === 0,
    all: () => [...byAddress.values()],
  };
}

const registry = new RegistryProvider({ nodeEnv: 'test' });

describe('SolanaMonitorAdapter', () => {
  let vm: SolanaVm;
  let usdc: Mint;
  let deposit: ZkpayDeposit;
  let chain: SolanaChain;
  let nextDigest = 1;

  const newWallet = async (): Promise<Address> => (await generateKeyPairSigner()).address;
  const newDeposit = async (): Promise<ZkpayDeposit> =>
    vm.deposit(await newWallet(), new Uint8Array(32).fill(nextDigest++));
  const tokenAsset = (mint: Mint): string => `${NETWORK}/token:${mint.address}`;
  const newAdapter = (): SolanaMonitorAdapter =>
    new SolanaMonitorAdapter({
      network: NETWORK,
      pool: chain.pool(),
      registry: registry.client,
    });

  async function scan(tx: RpcTransaction, watch = watching(deposit)): Promise<ScannedBlock> {
    chain.addBlock(100, [tx]);
    const [frame] = await newAdapter().fetchWindow(100n, 100n, watch);
    if (frame === undefined) throw new Error('No block was read');
    return frame;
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
    vm.fundWallet(deposit.destination);
    chain = new SolanaChain(NETWORK);
    chain.addBlock(99);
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
          deposit: deposit.address,
          asset: tokenAsset(usdc),
          merchantAmount: 995_000n,
          feeAmount: 5_000n,
          feeTo: 'treasury',
          sweptBy: vm.payerAddress,
          blockNumber: 100n,
          blockHash: 'hash-100',
        },
      ]);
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

    it('does not fetch a sweep of a deposit nobody watches', async () => {
      await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);

      const { sweepFacts } = await scan(
        await vm.run([vm.sweepNative(deposit)]),
        watching(await newDeposit()),
      );

      expect(sweepFacts).toEqual([]);
      expect(chain.countRequests('getTransaction')).toBe(0);
    });
  });

  describe('payments', () => {
    const summary = (candidates: readonly CandidateTransfer[]): object[] =>
      candidates.map(({ source, asset, amount, internal }) => ({ source, asset, amount, internal }));

    it('credits SOL and any token without fetching the transaction', async () => {
      const { candidates } = await scan(
        await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
        ]),
      );

      expect(summary(candidates)).toEqual([
        { source: `delta:${deposit.address}`, asset: SOL, amount: 2_000_000n, internal: false },
        {
          source: `delta:${vm.tokenAccount(deposit.address, usdc)}`,
          asset: tokenAsset(usdc),
          amount: 1_000_000n,
          internal: false,
        },
      ]);
      expect(chain.countRequests('getTransaction')).toBe(0);
    });

    it('credits a payment made next to a sweep of another deposit', async () => {
      const swept = await newDeposit();
      await vm.run(vm.payToken(swept.address, usdc, 400_000n));

      const { candidates, sweepFacts } = await scan(
        await vm.run([
          vm.sweepToken(swept, usdc),
          ...vm.payToken(deposit.address, usdc, 1_000_000n),
        ]),
        watching(deposit, swept),
      );

      expect(summary(candidates)).toEqual([
        {
          source: `delta:${vm.tokenAccount(deposit.address, usdc)}`,
          asset: tokenAsset(usdc),
          amount: 1_000_000n,
          internal: false,
        },
      ]);
      expect(sweepFacts).toMatchObject([{ deposit: swept.address, merchantAmount: 398_000n }]);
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

      expect(summary(candidates)).toMatchObject([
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
    let adapter: SolanaMonitorAdapter;

    beforeEach(async () => {
      mint = await vm.createMint(tokenProgram);
      associated = vm.tokenAccount(deposit.address, mint);
      other = await vm.createOtherTokenAccount(deposit.address, mint);
      await vm.run([
        vm.createTokenAccount(vm.treasury, mint),
        vm.createTokenAccount(deposit.address, mint),
      ]);
      warnings = [];
      adapter = new SolanaMonitorAdapter({
        network: NETWORK,
        pool: chain.pool(),
        registry: registry.client,
        logger: createLogger('test', {
          sink: (line) => warnings.push(JSON.parse(line) as object),
        }),
      });
    });

    async function read(...transactions: RpcTransaction[]): Promise<ScannedBlock> {
      chain.rollBackTo(99);
      chain.addBlock(100, transactions);
      const [frame] = await adapter.fetchWindow(100n, 100n, watching(deposit));
      if (frame === undefined) throw new Error('No block was read');
      return frame;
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

    it('warns once about money in the other account, however often its block is read', async () => {
      const paid = await vm.run([vm.mintToAccount(other, mint, 700_000n)]);

      await read(paid);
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

    it('refuses a balance that does not name its token program', async () => {
      const paid = await vm.run([vm.mintTo(deposit.address, mint, 1_000_000n)]);
      const postTokenBalances = paid.meta.postTokenBalances.map(
        ({ programId: _programId, ...balance }) => balance,
      );
      const cut = { ...paid, meta: { ...paid.meta, postTokenBalances } };

      await expect(read(cut as unknown as RpcTransaction)).rejects.toThrow('token program');
    });
  });

  describe('when the node falls short', () => {
    let paid: RpcTransaction;

    beforeEach(async () => {
      paid = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
    });

    const slots = (frames: readonly (ScannedBlock | null)[]): (bigint | undefined)[] =>
      frames.map((frame) => frame?.header.number);

    it('refuses a block until its sweep transaction can be read', async () => {
      chain.addBlock(100, [await vm.run([vm.sweepNative(deposit)])]);
      chain.fails = ({ method }) => method === 'getTransaction';
      const adapter = newAdapter();

      await expect(adapter.fetchWindow(100n, 100n, watching(deposit))).rejects.toMatchObject({
        name: 'UnreadBlockError',
        blockNumber: 100n,
        laterBlockRead: false,
      });

      chain.fails = () => false;
      const [frame] = await adapter.fetchWindow(100n, 100n, watching(deposit));
      expect(frame?.sweepFacts).toMatchObject([{ kind: 'swept', merchantAmount: 1_990_000n }]);
    });

    it('refuses a sweep transaction that came without its inner instructions', async () => {
      const sweep = await vm.run([vm.sweepNative(deposit)]);
      const cut = { ...sweep, meta: { ...sweep.meta, innerInstructions: null } };

      await expect(scan(cut as unknown as RpcTransaction)).rejects.toThrow(
        'Solana transaction has no inner instruction record',
      );
    });

    it('refuses a block that came without its transactions', async () => {
      chain.addBlock(100, [paid]);
      chain.omitsTransactions = true;

      await expect(
        newAdapter().fetchWindow(100n, 100n, watching(deposit)),
      ).rejects.toMatchObject({ name: 'UnreadBlockError', blockNumber: 100n });
    });

    it('returns the blocks before the first unread one', async () => {
      for (const slot of [100, 101, 102]) chain.addBlock(slot);
      chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 101;

      const frames = await newAdapter().fetchWindow(100n, 102n, watching(deposit));

      expect(slots(frames)).toEqual([100n]);
    });

    it('says whether later blocks could be read when the first one could not', async () => {
      for (const slot of [100, 101]) chain.addBlock(slot);
      chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 100;

      const read = newAdapter().fetchWindow(100n, 101n, watching(deposit));

      await expect(read).rejects.toBeInstanceOf(UnreadBlockError);
      await expect(read).rejects.toMatchObject({ blockNumber: 100n, laterBlockRead: true });
    });

    it('reads a block that getBlocks left out but a later block names as its parent', async () => {
      chain.addBlock(100);
      chain.addBlock(102, [paid]);
      chain.addBlock(103);
      chain.unlisted.add(100).add(102);

      const frames = await newAdapter().fetchWindow(100n, 103n, watching(deposit));

      expect(slots(frames)).toEqual([100n, 102n, 103n]);
      expect(frames[1]?.candidates).toMatchObject([{ amount: 2_000_000n }]);
    });

    it.each([100, 101])('refuses block 100 when it names %i as its parent', async (parentSlot) => {
      chain.addBlock(100);
      chain.addBlock(101);
      chain.wrongParentSlots.set(100, parentSlot);

      await expect(
        newAdapter().fetchWindow(100n, 101n, watching(deposit)),
      ).rejects.toMatchObject({ name: 'UnreadBlockError', blockNumber: 100n });
      await expect(newAdapter().block(100n)).rejects.toThrow();
    });

    it('refuses a block no node lists when it names itself as its parent', async () => {
      chain.addBlock(100);
      chain.addBlock(101);
      chain.unlisted.add(100);
      chain.wrongParentSlots.set(100, 100);

      await expect(
        newAdapter().fetchWindow(100n, 101n, watching(deposit)),
      ).rejects.toMatchObject({ name: 'UnreadBlockError', blockNumber: 100n });
    });

    it('names the left-out parent when that is the block it cannot read', async () => {
      for (const slot of [100, 101]) chain.addBlock(slot);
      chain.unlisted.add(100);
      chain.fails = ({ method, params }) => method === 'getBlock' && params[0] === 100;

      await expect(
        newAdapter().fetchWindow(100n, 101n, watching(deposit)),
      ).rejects.toMatchObject({ blockNumber: 100n, laterBlockRead: true });
    });

    it('reads at most 100 blocks of a wide window', async () => {
      for (let slot = 100; slot < 220; slot += 1) chain.addBlock(slot);
      const frames = await newAdapter().fetchWindow(100n, 219n, watching(deposit));
      expect(frames).toHaveLength(100);
      expect(chain.countRequests('getBlock')).toBe(100);
    });

    it('returns nothing when getBlocks lists nothing', async () => {
      chain.addBlock(100);
      chain.unlisted.add(100);

      expect(await newAdapter().fetchWindow(100n, 100n, watching(deposit))).toEqual([]);
    });

    it('says that a later block could be read when only a sweep in it is missing', async () => {
      const sweep = await vm.run([vm.sweepNative(deposit)]);
      for (const slot of [100, 101]) chain.addBlock(slot, [sweep]);
      chain.fails = ({ method }) => method === 'getTransaction';

      await expect(
        newAdapter().fetchWindow(100n, 101n, watching(deposit)),
      ).rejects.toMatchObject({ blockNumber: 100n, laterBlockRead: true });
    });

    it('refuses an answer about another execution of a sweep, and does not keep it', async () => {
      const [other, current] = [
        await vm.run([vm.transferSol(deposit.address, 3_000_000n), vm.sweepNative(deposit)]),
        await vm.run([vm.transferSol(deposit.address, 1_000_000n), vm.sweepNative(deposit)]),
      ];
      const adapter = newAdapter();
      const read = (): Promise<readonly ScannedBlock[]> =>
        adapter.fetchWindow(100n, 100n, watching(deposit));

      for (const [slot, answer] of [
        [100, other],
        [98, current],
      ] as const) {
        chain.rollBackTo(97);
        chain.addBlock(slot, [withSignature(answer, 'sweep')]);
        const elsewhere = chain.snapshot();
        chain.rollBackTo(97);
        chain.addBlock(100, [withSignature(current, 'sweep')]);
        chain.answersFrom = ({ method }) => (method === 'getTransaction' ? elsewhere : undefined);
        await expect(read()).rejects.toThrow();
      }

      chain.answersFrom = () => undefined;
      const [frame] = await read();
      expect(frame?.candidates).toMatchObject([{ amount: 1_000_000n }]);
      expect(frame?.sweepFacts).toMatchObject([{ merchantAmount: 995_000n }]);
    });

    it('throws from block() when no provider answers', async () => {
      chain.addBlock(100);
      const adapter = newAdapter();
      expect(await adapter.block(100n)).toMatchObject({ hash: 'hash-100', parentNumber: 99n });

      chain.fails = () => true;
      await expect(adapter.block(100n)).rejects.toThrow();
    });
  });

  describe('finalBlockHash', () => {
    const finalHash = (slot: bigint): Promise<string | null> => newAdapter().finalBlockHash(slot);

    beforeEach(() => {
      for (const slot of [100, 103, 104]) chain.addBlock(slot);
      chain.finalizedSlot = 103;
    });

    it('returns the hash of a final block with one request', async () => {
      expect(await finalHash(100n)).toBe('hash-100');
      expect(chain.requests).toMatchObject([
        { method: 'getBlock', params: [100, { commitment: 'finalized', transactionDetails: 'none' }] },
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
  });

  describe('when a block holds many transactions that mention a deposit', () => {
    const sweepCalls = (): number => chain.countRequests('getTransaction');

    async function mentions(count: number, name?: string): Promise<RpcTransaction[]> {
      const mention = await vm.run([vm.mention(vm.programId, deposit.address)]);
      return repeatTransaction(mention, count, name);
    }

    beforeEach(() => {
      chain.servesFullBlocks = false;
    });

    it('fetches several at once, within a limit', async () => {
      chain.addBlock(100, await mentions(30));

      await newAdapter().fetchWindow(100n, 100n, watching(deposit));

      expect(sweepCalls()).toBe(30);
      expect(chain.mostRequestsAtOnce).toBe(6);
    });

    it('fetches only the failed ones again', async () => {
      chain.addBlock(100, await mentions(30));
      chain.fails = ({ params }) => params[0] === 'copy-3';
      const adapter = newAdapter();
      await expect(adapter.fetchWindow(100n, 100n, watching(deposit))).rejects.toThrow();
      expect(sweepCalls()).toBe(30);

      chain.fails = () => false;
      await adapter.fetchWindow(100n, 100n, watching(deposit));
      expect(sweepCalls()).toBe(31);
    });

    it('reads them once the node recovers although it never serves the full block', async () => {
      chain.addBlock(100, await mentions(30));
      chain.fails = ({ method }) => method === 'getTransaction';
      const adapter = new SolanaMonitorAdapter({
        network: NETWORK,
        pool: chain.pool({ breakerOpenDurationMs: 30_000 }),
        registry: registry.client,
      });
      const read = (): Promise<unknown> => adapter.fetchWindow(100n, 100n, watching(deposit));
      await expect(read()).rejects.toThrow();

      chain.fails = () => false;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
      try {
        expect(await read()).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
    });

    it('spreads more of them than one pass may fetch over several passes', async () => {
      chain.addBlock(100, await mentions(400));
      chain.addBlock(101, await mentions(400, 'other'));
      const adapter = newAdapter();
      const read = (): Promise<unknown> => adapter.fetchWindow(100n, 101n, watching(deposit));

      await read().catch(() => undefined);
      expect(sweepCalls()).toBe(500);

      expect(await read()).toHaveLength(2);
      expect(sweepCalls()).toBe(800);
    });

    it('says whether the next attempt gets further', async () => {
      chain.addBlock(100, await mentions(600));
      const adapter = newAdapter();
      const read = (): Promise<unknown> => adapter.fetchWindow(100n, 100n, watching(deposit));

      chain.fails = ({ method }) => method === 'getTransaction';
      await expect(read()).rejects.toMatchObject({ hasMoreToRead: false });

      chain.fails = ({ params }) => params[0] === 'copy-3';
      await expect(read()).rejects.toMatchObject({ hasMoreToRead: true });
      await expect(read()).rejects.toMatchObject({ hasMoreToRead: false });
    });

    it('spends its requests on the first block before the next one', async () => {
      chain.addBlock(100, await mentions(900));
      chain.addBlock(101, await mentions(200, 'other'));
      chain.isSlow = ({ method, params }) => method === 'getBlock' && params[0] === 100;
      const adapter = newAdapter();
      const read = (): Promise<readonly ScannedBlock[]> =>
        adapter.fetchWindow(100n, 101n, watching(deposit));

      await expect(read()).rejects.toMatchObject({ blockNumber: 100n, hasMoreToRead: true });
      expect(await read()).toMatchObject([{ header: { number: 100n } }]);
    });

    it('finds a payment that is swept in the same transaction behind more than 500 of them', async () => {
      const paidAndSwept = await vm.run([
        vm.transferSol(deposit.address, 2_000_000n),
        vm.sweepNative(deposit),
      ]);
      chain.addBlock(100, [...(await mentions(600)), paidAndSwept]);
      const adapter = newAdapter();
      const read = (): Promise<readonly ScannedBlock[]> =>
        adapter.fetchWindow(100n, 100n, watching(deposit));

      await expect(read()).rejects.toMatchObject({
        readable: { candidates: [], sweepFacts: [] },
      });
      const [frame] = await read();
      expect(frame?.candidates).toMatchObject([{ amount: 2_000_000n }]);
      expect(sweepCalls()).toBe(601);
    });

    describe('and the node serves full blocks', () => {
      const fullBlocks = (): number =>
        chain.requests.filter(
          ({ params }) =>
            (params[1] as { transactionDetails?: string }).transactionDetails === 'full',
        ).length;

      beforeEach(() => {
        chain.servesFullBlocks = true;
      });

      it('reads all of them, sweeps included, with one request', async () => {
        const paidAndSwept = await vm.run([
          vm.transferSol(deposit.address, 2_000_000n),
          vm.sweepNative(deposit),
        ]);
        chain.addBlock(100, [...(await mentions(600)), paidAndSwept]);

        const [frame] = await newAdapter().fetchWindow(100n, 100n, watching(deposit));

        expect(frame?.candidates).toMatchObject([{ amount: 2_000_000n }]);
        expect(frame?.sweepFacts).toMatchObject([{ merchantAmount: 1_990_000n }]);
        expect(fullBlocks()).toBe(1);
        expect(sweepCalls()).toBe(0);
      });

      it('fetches a few of them on their own', async () => {
        chain.addBlock(100, await mentions(12));

        await newAdapter().fetchWindow(100n, 100n, watching(deposit));

        expect(fullBlocks()).toBe(0);
        expect(sweepCalls()).toBe(12);
      });

      it('does not use a full block from another fork', async () => {
        chain.addBlock(100, await mentions(30));
        const elsewhere = chain.snapshot();
        chain.rollBackTo(99);
        chain.addBlock(100, await mentions(30));
        chain.answersFrom = ({ params }) =>
          (params[1] as { transactionDetails?: string }).transactionDetails === 'full'
            ? elsewhere
            : undefined;

        await newAdapter().fetchWindow(100n, 100n, watching(deposit));

        expect(sweepCalls()).toBe(30);
      });
    });

    it('hands over the credits it is sure of along with the error', async () => {
      const payment = await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
      const paidAndSwept = await vm.run([
        vm.transferSol(deposit.address, 3_000_000n),
        vm.sweepNative(deposit),
      ]);
      chain.addBlock(100, [paidAndSwept, payment]);
      chain.fails = ({ method }) => method === 'getTransaction';

      await expect(
        newAdapter().fetchWindow(100n, 100n, watching(deposit)),
      ).rejects.toMatchObject({
        readable: {
          header: { number: 100n, hash: 'hash-100' },
          candidates: [{ txHash: payment.transaction.signatures[0], amount: 2_000_000n }],
          sweepFacts: [],
        },
      });
    });
  });

  describe('streamBlocks', () => {
    const LATER = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
    let node: YellowstoneNode | undefined;
    let adapter: SolanaMonitorAdapter;
    let controller: AbortController;
    let listeners: Set<(address: string) => void>;
    let loads: number;
    let betweenPages: () => void;
    let onSync: () => void;

    beforeEach(() => {
      listeners = new Set();
      loads = 0;
      betweenPages = () => undefined;
      onSync = () => undefined;
    });

    afterEach(async () => {
      adapter.close();
      await node?.close();
    });

    async function open(slots: readonly number[]): Promise<YellowstoneNode> {
      node = await startYellowstoneNode(chain, slots);
      adapter = new SolanaMonitorAdapter({
        network: NETWORK,
        pool: chain.pool({ grpcUrls: [node.url] }),
        registry: registry.client,
      });
      return node;
    }

    const announce = (address: string): void => {
      for (const listener of listeners) listener(address);
    };

    function feed(watch: WatchSet): WatchSet & WatchedAddressFeed {
      return {
        ...watch,
        syncSinceLast() {
          onSync();
          return Promise.resolve();
        },
        addressPages: async function* () {
          loads += 1;
          for (const { deposit: address } of watch.all()) {
            yield await Promise.resolve([address]);
            betweenPages();
          }
        },
        onAddressAdded(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    }

    async function readTo(last: number, deposits = [deposit]): Promise<StreamedBlock[]> {
      controller = new AbortController();
      const blocks: StreamedBlock[] = [];
      await adapter.streamBlocks({
        signal: controller.signal,
        watch: feed(watching(...deposits)),
        resumeAfter: () => Promise.resolve(98n),
        onBlock(block) {
          blocks.push(block);
          if (block.header.number === BigInt(last)) controller.abort();
          return Promise.resolve();
        },
      });
      return blocks;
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

    it('reads the same payments and sweeps from the stream as from getBlock', async () => {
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

      expect(streamed[0]?.candidates).toHaveLength(3);
      expect(streamed[0]?.sweepFacts).toHaveLength(2);
      const [, ...polled] = await newAdapter().fetchWindow(99n, 103n, watching(deposit));
      expect(streamed).toEqual(polled);
    });

    it('asks for the sweep program and every watched deposit, also one added while loading', async () => {
      const other = await newDeposit();
      chain.addBlock(100);
      const { requests } = await open([99, 100]);
      betweenPages = () => {
        betweenPages = () => undefined;
        announce(LATER);
      };

      await readTo(100, [deposit, other]);

      const expected = [vm.programId, deposit.address, LATER, other.address];
      expect(asksFor(requests[0], expected)).toBe(true);
    });

    it('asks for a deposit added while the stream is open', async () => {
      const { requests } = await open([99]);
      const done = readTo(100);
      await vi.waitFor(() => {
        expect(requests).toHaveLength(1);
      });

      announce(LATER);

      await vi.waitFor(() => {
        expect(requests).toHaveLength(2);
      });
      expect(asksFor(requests[1], [vm.programId, deposit.address, LATER])).toBe(true);
      controller.abort();
      await done;
    });

    it('marks a block that ends before the provider can know a deposit found by then', async () => {
      chain.addBlock(100);
      await open([99, 100]);
      onSync = () => {
        announce(LATER);
      };

      const [block] = await readTo(100);

      expect(block?.mayMissPayments).toBe(true);
    });

    it('loads the deposits again after that failed', async () => {
      chain.addBlock(100);
      await open([99, 100]);
      betweenPages = () => {
        throw new Error('database is down');
      };
      await expect(readTo(100)).rejects.toThrow('database is down');
      expect(listeners.size).toBe(0);

      betweenPages = () => undefined;

      expect(await readTo(100)).toHaveLength(1);
    });

    it('loads the deposits once for all its streams, and again after it was closed', async () => {
      chain.addBlock(100);
      await open([99, 100]);

      await readTo(100);
      await readTo(100);
      expect(loads).toBe(1);

      adapter.close();
      expect(listeners.size).toBe(0);
      await readTo(100);
      expect(loads).toBe(2);
      expect(listeners.size).toBe(1);
    });
  });
});
