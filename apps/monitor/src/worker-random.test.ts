import type { Instruction } from '@solana/kit';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CrashingStore } from '../../../test/crashing-store.js';
import {
  DenseChain,
  type DenseNodeState,
  type WatchedAsset,
} from '../../../test/dense-chain.js';
import { EvmNode } from '../../../test/evm-node.js';
import { BASE, MonitorHarness, SOLANA } from '../../../test/monitor-harness.js';
import {
  SolanaChain,
  withSignature,
  type SolanaNodeState,
} from '../../../test/solana/solana-chain.js';
import type {
  Mint,
  RpcTransaction,
  SolanaVm,
  ZkpayDeposit,
} from '../../../test/solana/solana-vm.js';
import type { FamilyAdapter } from './families/adapter.js';
import type { BlockFollowerWorker } from './worker.js';

vi.setConfig({ testTimeout: 120_000 });

const FIRST_HEIGHT = 100;
const ROUNDS = 35;
const SETTLING_PASSES = 60;
const MAX_REORG_DEPTH = 12;
const SEEDS = readSeeds(process.env['MONITOR_RANDOM_SEEDS'] ?? '1-5');

interface Effect {
  readonly direction: 'in' | 'sweep';
  /** How EVM coins move; without it, a token does. */
  readonly via?: 'native' | 'internal';
  readonly deposit?: WatchedAsset;
  readonly amount: bigint;
}

/** What a warning about blocks that were not read in full says. */
interface LeftOut {
  readonly block?: string;
  readonly from_block?: string;
  readonly to_block?: string;
}

interface RandomTransaction {
  readonly hash: string;
  readonly effects: readonly Effect[];
}

/** What a transaction did, as the chain and the `transfers` table both tell it. */
interface Movement {
  readonly tx: string;
  readonly direction: string;
  readonly amount: string;
  readonly height: number;
  readonly hash: string;
}

/** Answers the same question alike within one pass, whatever order the questions come in. */
type Dice = (question: string) => number;

/** A chain the test can grow and disturb, behind the adapter the worker reads it through. */
interface RandomChain {
  readonly network: string;
  readonly skipsHeights: boolean;
  createAdapter(): FamilyAdapter;
  addBlock(height: number, transactions: readonly RandomTransaction[]): void;
  rollBackTo(height: number): void;
  finalize(height: number): void;
  hashAt(height: number): string;
  /** What a new transaction could do; `variant` tells apart outcomes of the same transaction. */
  effects(variant: number): readonly Effect[];
  /** Calls `onRequest` before each answer, which may move the chain. */
  disturb(dice: Dice, onRequest: () => void): void;
  heal(): void;
}

function readSeeds(range: string): number[] {
  const [first = 1, last = first] = range.split('-').map(Number);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function hashOf(text: string): number {
  let hash = 2_166_136_261;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619);
  hash = Math.imul(hash ^ (hash >>> 15), 2_246_822_507);
  hash = Math.imul(hash ^ (hash >>> 13), 3_266_489_909);
  return (hash ^ (hash >>> 16)) >>> 0;
}

const newDice =
  (seed: string): Dice =>
  (question) =>
    hashOf(`${seed}/${question}`) / 2 ** 32;

function pick<T>(items: readonly T[], roll: number): T {
  return items[Math.floor(roll * items.length)] as T;
}

/** Remembers how the chain looked lately, for nodes that lag behind. */
class History<T> {
  private readonly states: T[] = [];

  record(state: T): void {
    this.states.push(state);
    if (this.states.length > 12) this.states.shift();
  }

  /** The state a node answers `question` from, or `undefined` when it is up to date. */
  answer(dice: Dice, provider: string, question: string): T | undefined {
    const providerLags = dice(`${provider} lags`) < 0.3;
    const lags = dice(`${provider} lags ${question}`) < (providerLags ? 0.6 : 0.05);
    return lags ? pick(this.states, dice(`${provider} since ${question}`)) : undefined;
  }
}

interface SolanaTemplate {
  readonly tx: RpcTransaction;
  readonly effects: readonly Effect[];
}

/** What people can do with a deposit, run by the program itself. */
async function runTemplates(
  vm: SolanaVm,
  deposit: ZkpayDeposit,
  token: Mint,
): Promise<SolanaTemplate[]> {
  const templates: SolanaTemplate[] = [];
  const add = async (effects: Effect[], ...instructions: Instruction[]): Promise<void> => {
    templates.push({ tx: await vm.run(instructions), effects });
  };
  for (const amount of [1_000_000n, 2_000_000n]) {
    const paid: Effect = { direction: 'in', amount };
    const swept: Effect = { direction: 'sweep', amount: (amount * 995n) / 1_000n };
    const pay = vm.transferSol(deposit.address, amount);
    const payToken = vm.payToken(deposit.address, token, amount);
    await add([paid, swept], pay, vm.sweepNative(deposit));
    await add([paid], pay);
    await add([swept], vm.sweepNative(deposit));
    await add([paid, swept], ...payToken, vm.sweepToken(deposit, token));
    await add([paid], ...payToken);
    await add([swept], vm.sweepToken(deposit, token));
  }
  await add([], vm.mention(vm.programId, deposit.address));

  const other = await vm.createOtherTokenAccount(deposit.address, token);
  const payOther = vm.mintToAccount(other, token, 1_000_000n);
  await add([], payOther);
  await add([], vm.sweepToken(deposit, token, { account: other }));
  await add([{ direction: 'in', amount: 1_000_000n }], payOther, vm.mintTo(deposit.address, token, 1_000_000n));
  await add(
    [{ direction: 'sweep', amount: 995_000n }],
    payOther,
    vm.sweepToken(deposit, token, { account: other }),
    vm.sweepToken(deposit, token),
  );

  const wrongDeposit = { ...deposit, digest: new Uint8Array(32).fill(0xee) };
  const pays = vm.transferSol(deposit.address, 1_000_000n);
  const failed = await vm.runAny([pays, vm.sweepToken(wrongDeposit, token)]);
  if (failed.meta.err === null) throw new Error('The sweep of a wrong deposit went through');
  return [...templates, { tx: failed, effects: [] }];
}

class RandomSolanaChain implements RandomChain {
  readonly network = SOLANA;
  readonly skipsHeights = true;
  private readonly chain = new SolanaChain(SOLANA);
  private readonly history = new History<SolanaNodeState>();

  private constructor(
    private readonly harness: MonitorHarness,
    private readonly templates: readonly SolanaTemplate[],
  ) {
    this.chain.addBlock(FIRST_HEIGHT - 1);
  }

  static async create(harness: MonitorHarness): Promise<RandomSolanaChain> {
    const { vm } = harness;
    const token = await vm.createMint();
    await vm.run([vm.createTokenAccount(vm.treasury, token)]);
    const deposits = [await harness.createSolanaPayment(), await harness.createSolanaPayment()];
    const templates: SolanaTemplate[] = [];
    for (const deposit of deposits) {
      vm.fundWallet(deposit.destination);
      templates.push(...(await runTemplates(vm, deposit, token)));
    }

    const poor = await harness.createSolanaPayment();
    const held = [vm.transferSol(poor.address, vm.rentMinimum), vm.sweepNative(poor)];
    templates.push({
      tx: await vm.run(held),
      effects: [
        { direction: 'in', amount: vm.rentMinimum },
        { direction: 'sweep', amount: vm.rentMinimum },
      ],
    });
    return new RandomSolanaChain(harness, templates);
  }

  createAdapter(): FamilyAdapter {
    const pool = this.chain.pool(['wss://node-1.example.com', 'wss://node-2.example.com']);
    return this.harness.solanaAdapter(this.chain, pool);
  }

  addBlock(slot: number, transactions: readonly RandomTransaction[]): void {
    this.chain.addBlock(
      slot,
      transactions.map(({ hash, effects }) => {
        const template = this.templates.find((known) => known.effects === effects);
        if (template === undefined) throw new Error('No template has these effects');
        return withSignature(template.tx, hash);
      }),
    );
    this.history.record(this.chain.snapshot());
  }

  rollBackTo(slot: number): void {
    this.chain.rollBackTo(slot);
  }

  finalize(slot: number): void {
    this.chain.finalizedSlot = slot;
    this.history.record(this.chain.snapshot());
  }

  hashAt(slot: number): string {
    return (this.chain.blockResponse(slot) as { blockhash: string }).blockhash;
  }

  effects(variant: number): readonly Effect[] {
    return pick(this.templates, variant).effects;
  }

  disturb(dice: Dice, onRequest: () => void): void {
    const outage = dice('outage') < 0.05;
    const noTransactions = dice('no transactions') < 0.15;
    const noHeaders = dice('no headers') < 0.15;
    this.chain.fails = ({ provider, method, params }) => {
      onRequest();
      if (outage || dice(`${provider} is down`) < 0.15) return true;
      const { transactionDetails } = (params[1] ?? {}) as { transactionDetails?: string };
      if (noHeaders && transactionDetails === 'none') return true;
      const roll = dice(`${provider} ${method} ${String(params[0])}`);
      if (method === 'getTransaction') return noTransactions || roll < 0.4;
      return roll < 0.2;
    };
    this.chain.answersFrom = ({ provider, method, params }) =>
      this.history.answer(dice, provider, `${method} ${String(params[0])}`);
    this.chain.unlisted.clear();
    for (const slot of this.chain.snapshot().blocks.keys()) {
      if (dice(`unlisted ${String(slot)}`) < 0.1) this.chain.unlisted.add(slot);
    }
  }

  heal(): void {
    this.chain.fails = () => false;
    this.chain.answersFrom = () => undefined;
    this.chain.unlisted.clear();
  }
}

class RandomEvmChain implements RandomChain {
  readonly network = BASE;
  readonly skipsHeights = false;
  private readonly history = new History<DenseNodeState>();

  private constructor(
    private readonly harness: MonitorHarness,
    private readonly chain: DenseChain,
    private readonly node: EvmNode,
    private readonly deposits: readonly WatchedAsset[],
  ) {
    chain.addBlock(FIRST_HEIGHT - 1);
  }

  static async create(
    harness: MonitorHarness,
    { servesBlockReceipts, servesTraces }: Pick<EvmNode, 'servesBlockReceipts' | 'servesTraces'>,
  ): Promise<RandomEvmChain> {
    const first = await harness.createBasePayment();
    const second = await harness.createBasePayment(0x77);
    const chain = new DenseChain(BASE, first);
    const node = new EvmNode(chain);
    node.servesBlockReceipts = servesBlockReceipts;
    node.servesTraces = servesTraces;
    return new RandomEvmChain(harness, chain, node, [first, second]);
  }

  createAdapter(): FamilyAdapter {
    return this.harness.evmAdapter(this.node, this.node.pool(['node-1', 'node-2']));
  }

  addBlock(height: number, transactions: readonly RandomTransaction[]): void {
    this.chain.addBlock(
      height,
      transactions.map(({ hash, effects }) => {
        const paid = effects.find(({ direction }) => direction === 'in');
        const swept = effects.find(({ direction }) => direction === 'sweep');
        const watched = (paid ?? swept)?.deposit;
        const paidVia = { native: 'paidNative', internal: 'paidInternally', token: 'paid' } as const;
        return {
          hash,
          failed: effects.length === 0,
          ...(watched && { watched }),
          ...(paid && { [paidVia[paid.via ?? 'token']]: paid.amount }),
          ...(swept && { swept: swept.amount }),
          ...(effects.length === 0 && { paidNative: 5_000_000n, paid: 5_000_000n }),
        };
      }),
    );
    this.history.record(this.chain.snapshot());
  }

  rollBackTo(height: number): void {
    this.chain.rollBackTo(height);
  }

  finalize(height: number): void {
    this.chain.final = height;
    this.history.record(this.chain.snapshot());
  }

  hashAt(height: number): string {
    return this.chain.snapshot().blocks.get(height)?.hash ?? '';
  }

  effects(variant: number): readonly Effect[] {
    const amount = pick([1_000_000n, 2_000_000n], variant);
    const deposit = pick(this.deposits, (variant * 13) % 1);
    const paid: Effect = { direction: 'in', amount, deposit };
    const swept: Effect = { direction: 'sweep', amount, deposit };
    return pick<readonly Effect[]>(
      [
        [paid],
        [{ ...paid, via: 'native' }],
        [this.node.servesTraces ? { ...paid, via: 'internal' } : paid],
        [swept],
        [paid, swept],
        [],
      ],
      (variant * 7) % 1,
    );
  }

  disturb(dice: Dice, onRequest: () => void): void {
    const outage = dice('outage') < 0.05;
    const noHeaders = dice('no headers') < 0.15;
    this.node.fails = ({ provider, method, subject, isHeader }) => {
      onRequest();
      if (outage || dice(`${provider} is down`) < 0.15) return true;
      return (noHeaders && isHeader) || dice(`${provider} ${method} ${subject}`) < 0.1;
    };
    this.node.misses = ({ provider, method, subject }) =>
      dice(`${provider} misses ${method} ${subject}`) < 0.15;
    this.node.answersFrom = ({ provider, method, subject }) =>
      this.history.answer(dice, provider, `${method} ${subject}`);
  }

  heal(): void {
    this.node.fails = () => false;
    this.node.misses = () => false;
    this.node.answersFrom = () => undefined;
  }
}

interface Block {
  readonly height: number;
  readonly transactions: readonly RandomTransaction[];
}

/** Grows a chain at random, replacing blocks above the final one now and then. */
class RandomMiner {
  private readonly blocks: Block[] = [];
  private finalCount = 1;
  private transactions = 0;

  constructor(
    private readonly chain: RandomChain,
    private readonly minFinalLag: number,
  ) {
    this.mine(FIRST_HEIGHT, []);
    chain.finalize(FIRST_HEIGHT);
    for (let i = 0; i < minFinalLag; i += 1) this.mine(this.tip() + 1, []);
  }

  playRound(dice: Dice): void {
    const replaceable = this.blocks.length - this.finalCount;
    const waiting =
      dice('reorg') < 0.25 && replaceable > 0
        ? this.dropBlocks(
            1 + Math.floor(dice('depth') * Math.min(replaceable, MAX_REORG_DEPTH)),
          )
        : [];
    const grown = dice('burst') < 0.15 ? 14 : 1 + Math.floor(dice('grown') * 3);
    this.grow(waiting.length > 0 ? grown + 2 : grown, waiting, dice);

    const behind = this.minFinalLag + Math.floor(dice('final lag') * 9);
    this.finalize(this.blocks.length - behind);
  }

  finish(): void {
    this.grow(3, [], () => 0.99);
    this.finalize(this.blocks.length);
  }

  tip(): number {
    return this.blocks.at(-1)?.height ?? FIRST_HEIGHT - 1;
  }

  /** Some heights an operator could want to have read again, not always final ones. */
  rescanTarget(dice: Dice): { readonly from: bigint; readonly to: bigint } {
    const from = FIRST_HEIGHT + Math.floor(dice('rescan from') * (this.tip() - FIRST_HEIGHT));
    return { from: BigInt(from), to: BigInt(from + Math.floor(dice('rescan length') * 10)) };
  }

  finalMovements(): Movement[] {
    return this.blocks.slice(0, this.finalCount).flatMap(({ height, transactions }) =>
      transactions.flatMap(({ hash: tx, effects }) =>
        effects.map(({ direction, amount }) => ({
          tx,
          direction,
          amount: amount.toString(),
          height,
          hash: this.chain.hashAt(height),
        })),
      ),
    );
  }

  private dropBlocks(count: number): RandomTransaction[] {
    const dropped = this.blocks.splice(-count);
    this.chain.rollBackTo(this.tip());
    return dropped.flatMap(({ transactions }) => transactions);
  }

  private grow(count: number, waiting: readonly RandomTransaction[], dice: Dice): void {
    for (let i = 0; i < count; i += 1) {
      const roll = (question: string): number => dice(`${question} ${String(i)}`);
      const skipped = this.chain.skipsHeights && roll('skips') < 0.25 ? 1 + Math.floor(roll('how many') * 3) : 0;
      const included = waiting
        .filter(({ hash }) => Math.floor(dice(`${hash} waits`) * (count + 1)) === i)
        .map((transaction) =>
          dice(`${transaction.hash} changes`) < 0.3
            ? { ...transaction, effects: this.chain.effects(dice(`${transaction.hash} becomes`)) }
            : transaction,
        );
      const fresh = roll('transaction') < 0.4 ? [this.newTransaction(roll('effects'))] : [];
      this.mine(this.tip() + 1 + skipped, [...included, ...fresh]);
    }
  }

  private newTransaction(variant: number): RandomTransaction {
    this.transactions += 1;
    return { hash: `tx-${String(this.transactions)}`, effects: this.chain.effects(variant) };
  }

  private mine(height: number, transactions: readonly RandomTransaction[]): void {
    this.blocks.push({ height, transactions });
    this.chain.addBlock(height, transactions);
  }

  private finalize(count: number): void {
    this.finalCount = Math.max(this.finalCount, count);
    this.chain.finalize(this.blocks[this.finalCount - 1]?.height ?? FIRST_HEIGHT);
  }
}

describe('BlockFollowerWorker on a random chain', () => {
  let harness: MonitorHarness;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
  });

  afterAll(async () => {
    await harness.close();
  });

  const confirmedMovements = (): Promise<Movement[]> =>
    harness.dataSource.query(
      `SELECT tx_hash AS tx, direction, amount::text, block_number::int AS height, block_hash AS hash
       FROM transfers WHERE status = 'confirmed'`,
    );

  const inOrder = (movements: readonly Movement[]): string[] =>
    movements
      .map(({ tx, direction, amount, height, hash }) => [tx, direction, amount, height, hash].join())
      .sort();

  const query = (sql: string): Promise<object[]> => harness.dataSource.query(sql);

  const outcome = async (): Promise<object> => ({
    transfers: await query(
      `SELECT tx_hash, direction, source, amount::text, fee_amount::text, asset, role, match, status,
              block_number::text, block_hash
       FROM transfers WHERE status <> 'dropped' ORDER BY tx_hash, direction, source`,
    ),
    payment: await query(
      `SELECT status, amount_status, settlement_status, received_confirmed, received_pending
       FROM payments ORDER BY digest`,
    ),
  });

  /** Lets the worker do one pass and checks that it confirmed nothing the final chain lacks. */
  async function passSafely(
    worker: BlockFollowerWorker,
    miner: RandomMiner,
    pass: () => Promise<unknown> = () => worker.stepOnce(),
  ): Promise<void> {
    await pass().catch(() => undefined);
    const onFinalChain = new Set(inOrder(miner.finalMovements()));
    const confirmed = inOrder(await confirmedMovements());
    expect(confirmed.filter((movement) => !onFinalChain.has(movement))).toEqual([]);
    expect(worker.haltReason).toBeNull();
  }

  async function streamTip(
    worker: BlockFollowerWorker,
    chain: RandomChain,
    miner: RandomMiner,
  ): Promise<void> {
    const adapter = chain.createAdapter();
    const tip = BigInt(miner.tip());
    const frames = await adapter.fetchWindow?.(tip, tip, await harness.loadWatchSet(adapter));
    const frame = frames?.at(-1);
    if (frame) await worker.ingestStreamedFrame(frame);
  }

  /** Steps until everything up to the tip is read and confirmed. */
  async function settle(worker: BlockFollowerWorker, miner: RandomMiner): Promise<void> {
    for (let pass = 0; pass < SETTLING_PASSES; pass += 1) {
      await passSafely(worker, miner);
      const [{ open } = { open: true }] = await harness.dataSource.query<{ open: boolean }[]>(
        `SELECT final_block <> $1 OR EXISTS (
           SELECT FROM transfers WHERE status IN ('detected', 'confirming')
         ) AS open FROM monitor_cursors`,
        [miner.tip()],
      );
      if (!open) return;
    }
    expect.unreachable('The worker did not settle');
  }

  /** Reads what the logs name as left out, which is all an operator has to go by. */
  async function rescanLeftOut(worker: BlockFollowerWorker, miner: RandomMiner): Promise<void> {
    const heights = ['monitor_block_skipped', 'monitor_jumped_ahead', 'monitor_trace_unread']
      .flatMap((message) => harness.warnings(message) as LeftOut[])
      .flatMap(({ block, from_block = block, to_block = block }) => {
        const [from, to] = [Number(from_block), Math.min(Number(to_block), miner.tip())];
        return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
      });
    for (const height of new Set(heights)) {
      await worker.rescanRange(BigInt(height), BigInt(height));
    }
  }

  function moverWithin(dice: Dice, miner: RandomMiner): () => void {
    let requestsLeft = dice('moves within the pass') < 0.3 ? 1 + Math.floor(dice('when') * 20) : 0;
    return () => {
      requestsLeft -= 1;
      if (requestsLeft === 0) miner.playRound((question) => dice(`within ${question}`));
    };
  }

  async function run(seed: number, chain: RandomChain): Promise<void> {
    const seedDice = newDice(String(seed));
    const miner = new RandomMiner(chain, seed % 2 === 0 ? 70 : 0);
    let options = {
      windowSize: pick([1, 3, 20], seedDice('window')),
      checkpointIntervalBlocks: pick([1, 4], seedDice('checkpoint')),
      maxBlocksBehind: pick([1_000n, 20n], seedDice('jump')),
    };
    let store = new CrashingStore(harness.dataSource, harness.redis);
    let holderId = 'first-holder';
    const newWorker = (): Promise<BlockFollowerWorker> => {
      store = new CrashingStore(harness.dataSource, harness.redis);
      const { dataSource, redis } = store;
      return harness.startWorker(chain.createAdapter(), { ...options, dataSource, redis, holderId });
    };
    let worker = await newWorker();
    let replaced: BlockFollowerWorker | undefined;
    let restoreValkey = await harness.copyValkey();

    for (let round = 0; round < ROUNDS; round += 1) {
      const dice = newDice(`${String(seed)}/${String(round)}`);
      if (dice('chain moves') < 0.7) miner.playRound(dice);
      if (dice('restart') < 0.1) {
        await worker.stop();
        worker = await newWorker();
      }
      if (dice('lease runs out') < 0.08) {
        await harness.redis.del(`zkpay:lease:monitor:${chain.network}`);
        replaced = worker;
        holderId = `holder-${String(round)}`;
        worker = await newWorker();
      }
      if (dice('valkey is emptied') < 0.05) await harness.redis.flushdb();
      if (dice('valkey fails over') < 0.07) await restoreValkey();
      if (dice('valkey is copied') < 0.2) restoreValkey = await harness.copyValkey();

      chain.disturb(dice, moverWithin(dice, miner));
      if (dice('crash') < 0.2) store.dieAfter(1 + Math.floor(dice('crash at') ** 2 * 120));
      if (dice('connection drops') < 0.2) {
        store.disconnectAfter(1 + Math.floor(dice('drops at') ** 2 * 120));
      }
      const current = worker;
      const streams = dice('streams') < 0.3;
      const pass = async (): Promise<unknown> => {
        const follow = streams ? streamTip(current, chain, miner) : current.stepOnce();
        const { from, to } = miner.rescanTarget(dice);
        const rescan = dice('operator rescans') < 0.2 ? current.rescanRange(from, to) : undefined;
        return Promise.allSettled([follow, rescan, replaced?.stepOnce()]);
      };
      await passSafely(worker, miner, pass);
      await replaced?.stop();
      replaced = undefined;
      if (store.isDead) worker = await newWorker();
      store.dieAfter(Infinity);
      store.disconnectAfter(Infinity);
    }

    chain.heal();
    miner.finish();
    await settle(worker, miner);
    await rescanLeftOut(worker, miner);
    await worker.stop();
    expect(inOrder(await confirmedMovements())).toEqual(inOrder(miner.finalMovements()));
    const recovered = await outcome();

    await harness.redis.flushdb();
    await harness.dataSource.query('TRUNCATE events, transfers, monitor_cursors CASCADE');
    await harness.dataSource.query(
      `UPDATE payments SET status = DEFAULT, amount_status = DEFAULT, settlement_status = DEFAULT,
         received_confirmed = DEFAULT, received_pending = DEFAULT, exceptions = DEFAULT`,
    );
    options = { ...options, maxBlocksBehind: 1_000n };
    const fresh = await newWorker();
    await settle(fresh, miner);
    await fresh.stop();
    expect(recovered).toEqual(await outcome());
  }

  it.each(SEEDS)('agrees with Solana and a fresh worker, seed %i', async (seed) => {
    await harness.reset();
    await run(seed, await RandomSolanaChain.create(harness));
  });

  it.each(SEEDS)('agrees with an EVM chain and a fresh worker, seed %i', async (seed) => {
    await harness.reset();
    await run(seed, await RandomEvmChain.create(harness, { servesBlockReceipts: true, servesTraces: true }));
  });

  it.each(SEEDS)('agrees with an EVM chain read by logs and a fresh worker, seed %i', async (seed) => {
    await harness.reset();
    await run(seed, await RandomEvmChain.create(harness, { servesBlockReceipts: false, servesTraces: false }));
  });
});
