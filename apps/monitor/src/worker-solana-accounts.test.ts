import type { Address, Instruction } from '@solana/kit';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MonitorHarness, SOLANA } from '../../../test/monitor-harness.js';
import { SolanaChain } from '../../../test/solana/solana-chain.js';
import type { Mint, SolanaVm, ZkpayDeposit } from '../../../test/solana/solana-vm.js';
import type { BlockFollowerWorker } from './worker.js';

const FULL_AMOUNT = 2_000_000n;

describe('BlockFollowerWorker with several token accounts of one Solana deposit', () => {
  let harness: MonitorHarness;
  let vm: SolanaVm;
  let usdc: Mint;
  let deposit: ZkpayDeposit;
  let other: Address;
  let chain: SolanaChain;
  let worker: BlockFollowerWorker;
  let nextSlot: number;

  beforeAll(async () => {
    harness = await MonitorHarness.create();
    ({ vm } = harness);
    usdc = harness.createSolanaUsdc();
    await vm.run([vm.createTokenAccount(vm.treasury, usdc)]);
  });

  beforeEach(async () => {
    await harness.reset();
    deposit = await harness.createSolanaPayment(usdc);
    other = await vm.createOtherTokenAccount(deposit.address, usdc);
    await vm.run([vm.createTokenAccount(deposit.address, usdc)]);
    chain = new SolanaChain(SOLANA);
    chain.addBlock(99);
    nextSlot = 100;
    worker = await harness.startWorker(harness.solanaAdapter(chain));
  });

  afterEach(async () => {
    await worker.stop();
  });

  afterAll(async () => {
    await harness.close();
  });

  const payAssociated = (amount: bigint): Instruction => vm.mintTo(deposit.address, usdc, amount);
  const payOther = (amount: bigint): Instruction => vm.mintToAccount(other, usdc, amount);
  const sweepAssociated = (): Instruction => vm.sweepToken(deposit, usdc);
  const sweepOther = (): Instruction => vm.sweepToken(deposit, usdc, { account: other });

  /** Runs one transaction in a block of its own and lets the monitor confirm it. */
  async function confirm(...instructions: Instruction[]): Promise<void> {
    chain.addBlock(nextSlot, [await vm.run(instructions)]);
    chain.finalizedSlot = nextSlot;
    nextSlot += 1;
    await worker.stepOnce();
  }

  async function received(): Promise<object | undefined> {
    const [row] = await harness.dataSource.query<object[]>(
      `SELECT status, settlement_status AS settlement, received_confirmed::int AS confirmed
       FROM payments`,
    );
    return row;
  }

  async function eventTypes(): Promise<string[]> {
    const rows = await harness.dataSource.query<{ type: string }[]>(
      'SELECT type FROM events ORDER BY seq',
    );
    return rows.map(({ type }) => type);
  }

  it('forwards a payment to the associated account', async () => {
    await confirm(payAssociated(FULL_AMOUNT));
    await confirm(sweepAssociated());

    expect(await received()).toEqual({
      status: 'paid',
      settlement: 'forwarded',
      confirmed: 2_000_000,
    });
    expect(await eventTypes()).toContain('payment.forwarded');
  });

  it('forwards a payment that is swept next to a call with 10,000 bytes of data', async () => {
    await confirm(payAssociated(FULL_AMOUNT));
    await confirm(sweepAssociated(), vm.callWithLongData());

    expect(await received()).toMatchObject({ status: 'paid', settlement: 'forwarded' });
    expect(await eventTypes()).toContain('payment.forwarded');
    expect(harness.skippedBlocks()).toEqual([]);
  });

  it('forwards a payment that shares one transaction with its sweep and such a call', async () => {
    await confirm(payAssociated(FULL_AMOUNT), sweepAssociated(), vm.callWithLongData());

    expect(await received()).toEqual({
      status: 'paid',
      settlement: 'forwarded',
      confirmed: 2_000_000,
    });
    expect(harness.skippedBlocks()).toEqual([]);
  });

  it('stores nothing when only another account is paid and swept', async () => {
    await confirm(payOther(FULL_AMOUNT));
    await confirm(sweepOther());

    expect(await harness.transfers()).toEqual([]);
    expect(await received()).toEqual({ status: 'waiting', settlement: 'none', confirmed: 0 });
    expect(await eventTypes()).toEqual([]);
  });

  it('counts only what the associated account received', async () => {
    await confirm(payAssociated(1_500_000n), payOther(FULL_AMOUNT));

    expect(await received()).toEqual({
      status: 'partial',
      settlement: 'none',
      confirmed: 1_500_000,
    });
  });

  it('does not change a payment when another account is swept before it', async () => {
    await confirm(payAssociated(FULL_AMOUNT), payOther(FULL_AMOUNT));
    const [before, eventsBefore] = [await received(), await eventTypes()];

    await confirm(sweepOther());

    expect(before).toEqual({ status: 'paid', settlement: 'none', confirmed: 2_000_000 });
    expect(await received()).toEqual(before);
    expect(await eventTypes()).toEqual(eventsBefore);
  });

  it('does not hold a payment because another account is frozen', async () => {
    await confirm(payAssociated(FULL_AMOUNT), payOther(FULL_AMOUNT));
    await vm.run([vm.freezeAccount(other, usdc)]);

    await confirm(sweepOther());

    expect(await received()).toMatchObject({ status: 'paid', settlement: 'none' });
  });

  it('holds a payment when the associated account is frozen', async () => {
    await confirm(payAssociated(FULL_AMOUNT));
    await vm.run([vm.freeze(deposit.address, usdc)]);

    await confirm(sweepAssociated());

    expect(await received()).toMatchObject({ status: 'held', settlement: 'held' });
  });

  it.each([
    ['before', (): Instruction[] => [sweepOther(), sweepAssociated()]],
    ['after', (): Instruction[] => [sweepAssociated(), sweepOther()]],
  ])('records one sweep when another account is swept right %s it', async (_order, sweeps) => {
    await confirm(payAssociated(FULL_AMOUNT), payOther(1_000_000n));

    await confirm(...sweeps());

    expect(await harness.transfers()).toMatchObject([
      { direction: 'in', amount: '2000000' },
      { direction: 'sweep', amount: '1990000' },
    ]);
    expect(await received()).toMatchObject({ settlement: 'forwarded' });
  });
});
