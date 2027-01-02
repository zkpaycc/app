import { readFileSync } from 'node:fs';
import { generateKeyPairSigner, type Address, type Instruction } from '@solana/kit';
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  computeSolanaProgramHash,
  schemeConstants,
} from '@zkpay/chains/solana';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SolanaVm,
  type Mint,
  type RpcTransaction,
  type ZkpayDeposit,
} from '../../../../../test/solana/solana-vm.js';
import {
  readSolanaSweeps,
  type SolanaSweep,
  type SolanaTransaction,
} from './solana-sweeps.js';
import { toSolanaTransaction } from './solana-transaction.js';

const PROGRAM_ID = '7zkPay11111111111111111111111111111111111111';

describe('readSolanaSweeps', () => {
  let vm: SolanaVm;
  let deposit: ZkpayDeposit;
  let usdc: Mint;
  let nextDigest = 1;

  const newWallet = async (): Promise<Address> => (await generateKeyPairSigner()).address;
  const newDeposit = (destination: Address): ZkpayDeposit =>
    vm.deposit(destination, new Uint8Array(32).fill(nextDigest++));
  const newDepositForUsdc = async (): Promise<ZkpayDeposit> => {
    const created = newDeposit(await newWallet());
    await vm.run([vm.createTokenAccount(created.destination, usdc)]);
    return created;
  };
  const read = (tx: RpcTransaction, programIds = [PROGRAM_ID]): SolanaSweep[] =>
    readSolanaSweeps(toSolanaTransaction(tx), new Set(programIds));

  beforeAll(async () => {
    vm = await SolanaVm.create(PROGRAM_ID);
    usdc = await vm.createMint();
    await vm.run([vm.createTokenAccount(vm.treasury, usdc)]);
  });

  beforeEach(async () => {
    deposit = await newDepositForUsdc();
  });

  it('runs the program the SDK verifies', () => {
    const elf = readFileSync(new URL('../../../../../test/solana/programs/zkpay.so', import.meta.url));
    expect(computeSolanaProgramHash(elf).programHash).toBe(schemeConstants().programHash);
  });

  it('reads a native sweep with its fee', async () => {
    vm.fundWallet(deposit.destination);
    await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);

    expect(read(await vm.run([vm.sweepNative(deposit)]))).toEqual([
      {
        kind: 'swept',
        deposit: deposit.address,
        account: deposit.address,
        token: null,
        merchantAmount: 1_990_000n,
        feeAmount: 10_000n,
      },
    ]);
  });

  it('reads a token sweep, ignoring the transfers that create the merchant account', async () => {
    deposit = newDeposit(await newWallet());
    await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));

    const tx = await vm.run([
      vm.createTokenAccount(deposit.destination, usdc),
      vm.sweepToken(deposit, usdc),
    ]);

    expect(read(tx)).toEqual([
      {
        kind: 'swept',
        deposit: deposit.address,
        account: vm.tokenAccount(deposit.address, usdc),
        token: { mint: usdc.address, program: TOKEN_PROGRAM_ID },
        merchantAmount: 995_000n,
        feeAmount: 5_000n,
      },
    ]);
  });

  it('reports no fee when the treasury has no token account', async () => {
    const mint = await vm.createMint();
    await vm.run([
      vm.createTokenAccount(deposit.destination, mint),
      ...vm.payToken(deposit.address, mint, 1_000_000n),
    ]);

    expect(read(await vm.run([vm.sweepToken(deposit, mint)]))).toMatchObject([
      { kind: 'swept', merchantAmount: 1_000_000n, feeAmount: 0n },
    ]);
  });

  it('reports the gross amount of a Token-2022 mint with a transfer fee', async () => {
    const mint = await vm.createTransferFeeMint(100);
    await vm.run([
      vm.createTokenAccount(vm.treasury, mint),
      vm.createTokenAccount(deposit.destination, mint),
      ...vm.payToken(deposit.address, mint, 1_000_000n),
    ]);

    expect(read(await vm.run([vm.sweepToken(deposit, mint)]))).toMatchObject([
      {
        kind: 'swept',
        token: { mint: mint.address, program: TOKEN_2022_PROGRAM_ID },
        merchantAmount: 995_000n,
        feeAmount: 5_000n,
      },
    ]);
  });

  it('reads a sweep of a mint with a transfer hook', async () => {
    const { mint, extras } = await vm.createHookMint();
    await vm.run([
      vm.createTokenAccount(vm.treasury, mint),
      vm.createTokenAccount(deposit.destination, mint),
      ...vm.payToken(deposit.address, mint, 1_000_000n),
    ]);

    expect(read(await vm.run([vm.sweepToken(deposit, mint, { extras })]))).toMatchObject([
      { kind: 'swept', merchantAmount: 995_000n, feeAmount: 5_000n },
    ]);
  });

  it('reads sweeps called through another program', async () => {
    vm.fundWallet(deposit.destination);
    await vm.run([
      vm.transferSol(deposit.address, 2_000_000n),
      ...vm.payToken(deposit.address, usdc, 1_000_000n),
    ]);

    const tx = await vm.run([
      vm.viaCpi(vm.sweepToken(deposit, usdc)),
      vm.viaCpi(vm.sweepNative(deposit)),
    ]);

    expect(read(tx)).toMatchObject([
      { kind: 'swept', token: { mint: usdc.address }, merchantAmount: 995_000n, feeAmount: 5_000n },
      { kind: 'swept', token: null, merchantAmount: 1_990_000n, feeAmount: 10_000n },
    ]);
  });

  it('keeps sweeps of several deposits in one transaction apart', async () => {
    const other = await newDepositForUsdc();
    await vm.run([
      ...vm.payToken(deposit.address, usdc, 1_000_000n),
      ...vm.payToken(other.address, usdc, 400_000n),
    ]);

    expect(read(await vm.run([vm.sweepToken(deposit, usdc), vm.sweepToken(other, usdc)]))).toMatchObject([
      { deposit: deposit.address, merchantAmount: 995_000n },
      { deposit: other.address, merchantAmount: 398_000n },
    ]);
  });

  it('reads both sweeps when a deposit is paid again between them', async () => {
    const tx = await vm.run([
      ...vm.payToken(deposit.address, usdc, 1_000_000n),
      vm.sweepToken(deposit, usdc),
      vm.mintTo(deposit.address, usdc, 200_000n),
      vm.sweepToken(deposit, usdc),
    ]);

    expect(read(tx)).toMatchObject([{ merchantAmount: 995_000n }, { merchantAmount: 199_000n }]);
  });

  it('resolves accounts loaded from a lookup table', async () => {
    await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
    const sweep = vm.sweepToken(deposit, usdc);
    const table = vm.createLookupTable(
      await newWallet(),
      (sweep.accounts ?? []).map((account) => account.address),
    );

    const tx = await vm.run([sweep], table);

    expect(tx.transaction.message.accountKeys).not.toContain(deposit.address);
    expect(read(tx)).toMatchObject([{ deposit: deposit.address, merchantAmount: 995_000n }]);
  });

  it('ignores a failed sweep', async () => {
    await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
    const wrongDeposit = { ...deposit, digest: new Uint8Array(32).fill(0xee) };

    const tx = await vm.runAny([vm.sweepToken(deposit, usdc), vm.sweepToken(wrongDeposit, usdc)]);

    expect(tx.meta.err).not.toBeNull();
    expect(read(tx)).toEqual([]);
  });

  it('ignores the calls of a program it was not told about', async () => {
    await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
    const tx = await vm.run([vm.sweepToken(deposit, usdc)]);

    expect(read(tx, ['So11111111111111111111111111111111111111112'])).toEqual([]);
  });

  it('ignores a call whose deposit is not derived from its destination and digest', async () => {
    await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
    const tx = toSolanaTransaction(await vm.run([vm.sweepToken(deposit, usdc)]));
    const forged = {
      ...tx,
      accountKeys: tx.accountKeys.map((key) => (key === deposit.address ? vm.payerAddress : key)),
    };

    expect(readSolanaSweeps(forged, new Set([PROGRAM_ID]))).toEqual([]);
  });

  it('ignores a transfer made further down than the calls of the sweep itself', async () => {
    vm.fundWallet(deposit.destination);
    await vm.run([vm.transferSol(deposit.address, 2_000_000n)]);
    const tx = toSolanaTransaction(await vm.run([vm.sweepNative(deposit)]));
    const feeSentDeeper = {
      ...tx,
      innerInstructions: tx.innerInstructions.map((group) => ({
        ...group,
        instructions: group.instructions.map((ix, i) => ({ ...ix, stackHeight: 2 + i })),
      })),
    };

    expect(readSolanaSweeps(feeSentDeeper, new Set([PROGRAM_ID]))).toMatchObject([
      { kind: 'swept', merchantAmount: 1_990_000n, feeAmount: 0n },
    ]);
  });

  it('refuses inner instructions without a stack height', async () => {
    await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
    const tx = toSolanaTransaction(await vm.run([vm.sweepToken(deposit, usdc)]));
    const withoutHeights = {
      ...tx,
      innerInstructions: tx.innerInstructions.map((group) => ({
        ...group,
        instructions: group.instructions.map((ix) => ({ ...ix, stackHeight: null })),
      })),
    };

    expect(() => readSolanaSweeps(withoutHeights, new Set([PROGRAM_ID]))).toThrow(/stack height/);
  });

  describe('when a deposit has another token account next to its associated one', () => {
    let other: Address;

    beforeEach(async () => {
      other = await vm.createOtherTokenAccount(deposit.address, usdc);
      await vm.run([
        ...vm.payToken(deposit.address, usdc, 1_000_000n),
        vm.mintToAccount(other, usdc, 400_000n),
      ]);
    });

    it('names the account of each sweep, whichever comes first and however it is called', async () => {
      const associated = vm.tokenAccount(deposit.address, usdc);
      const sweepAssociated = { account: associated, merchantAmount: 995_000n, feeAmount: 5_000n };
      const sweepOther = { account: other, merchantAmount: 398_000n, feeAmount: 2_000n };

      const tx = await vm.run([
        vm.viaCpi(vm.sweepToken(deposit, usdc, { account: other })),
        vm.sweepToken(deposit, usdc),
      ]);
      expect(read(tx)).toMatchObject([sweepOther, sweepAssociated]);

      await vm.run([
        vm.mintTo(deposit.address, usdc, 1_000_000n),
        vm.mintToAccount(other, usdc, 400_000n),
      ]);
      const reversed = await vm.run([
        vm.sweepToken(deposit, usdc),
        vm.viaCpi(vm.sweepToken(deposit, usdc, { account: other })),
      ]);
      expect(read(reversed)).toMatchObject([sweepAssociated, sweepOther]);
    });

    it('names the account that is held while the other one is swept', async () => {
      await vm.run([vm.freezeAccount(other, usdc)]);

      const tx = await vm.run([
        vm.sweepToken(deposit, usdc, { account: other }),
        vm.sweepToken(deposit, usdc),
      ]);

      expect(read(tx)).toMatchObject([
        { kind: 'swept', account: vm.tokenAccount(deposit.address, usdc) },
        { kind: 'deferred', account: other, amountHeld: 400_000n },
      ]);
    });
  });

  describe('when a call cannot be matched to the account it swept', () => {
    let tx: SolanaTransaction;

    const editInstruction = (
      edit: (accounts: readonly number[]) => readonly number[],
    ): SolanaTransaction => ({
      ...tx,
      instructions: tx.instructions.map((ix) => ({ ...ix, accounts: edit(ix.accounts) })),
    });

    beforeEach(async () => {
      await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));
      tx = toSolanaTransaction(await vm.run([vm.sweepToken(deposit, usdc)]));
    });

    it('refuses a sweep that does not list its token program', () => {
      const cut = editInstruction((accounts) => accounts.slice(0, 6));

      expect(() => readSolanaSweeps(cut, new Set([PROGRAM_ID]))).toThrow(/does not list/);
    });

    it('refuses a transfer out of an account the sweep does not name', () => {
      const elsewhere = editInstruction((accounts) => accounts.with(1, accounts[0] ?? 0));

      expect(() => readSolanaSweeps(elsewhere, new Set([PROGRAM_ID]))).toThrow(/another account/);
    });
  });

  describe('when the program moves nothing', () => {
    const loggedDeferral = (tx: RpcTransaction): boolean =>
      tx.meta.logMessages.some((line) =>
        line.startsWith(`Program data: ${Buffer.from('zkpay.deferred').toString('base64')}`),
      );

    it('reports SOL held because the destination would stay below the rent minimum', async () => {
      await vm.run([vm.transferSol(deposit.address, vm.rentMinimum)]);

      const tx = await vm.run([vm.sweepNative(deposit)]);

      expect(loggedDeferral(tx)).toBe(true);
      expect(read(tx)).toEqual([
        {
          kind: 'deferred',
          deposit: deposit.address,
          account: deposit.address,
          token: null,
          amountHeld: vm.rentMinimum,
        },
      ]);
    });

    it('reports SOL paid and held in the same transaction', async () => {
      const tx = await vm.run([
        vm.transferSol(deposit.address, vm.rentMinimum),
        vm.sweepNative(deposit),
      ]);

      expect(loggedDeferral(tx)).toBe(true);
      expect(read(tx)).toMatchObject([{ kind: 'deferred', amountHeld: vm.rentMinimum }]);
    });

    it('reports tokens held in a frozen deposit account', async () => {
      await vm.run([...vm.payToken(deposit.address, usdc, 1_000_000n), vm.freeze(deposit.address, usdc)]);

      const tx = await vm.run([vm.sweepToken(deposit, usdc)]);

      expect(loggedDeferral(tx)).toBe(true);
      expect(read(tx)).toMatchObject([
        { kind: 'deferred', token: { mint: usdc.address }, amountHeld: 1_000_000n },
      ]);
    });

    const waysToPay = [
      ['a transfer', (pay: Instruction) => pay],
      ['a batch of the token program', (pay: Instruction) => vm.viaBatch(pay)],
    ] as const;

    it.each(waysToPay)(
      'reports tokens that arrive by %s and stay because the merchant account is frozen',
      async (_way, wrap) => {
        await vm.run([
          ...vm.payToken(vm.payerAddress, usdc, 1_000_000n),
          vm.freeze(deposit.destination, usdc),
        ]);

        const tx = await vm.run([
          vm.createTokenAccount(deposit.address, usdc),
          wrap(vm.transferToken(deposit.address, usdc, 1_000_000n)),
          vm.sweepToken(deposit, usdc),
        ]);

        expect(loggedDeferral(tx)).toBe(true);
        expect(read(tx)).toMatchObject([
          { kind: 'deferred', token: { mint: usdc.address }, amountHeld: 1_000_000n },
        ]);
      },
    );

    it('reports all that is held when more arrives after the sweep', async () => {
      await vm.run([...vm.payToken(deposit.address, usdc, 1_000_000n), vm.freeze(deposit.destination, usdc)]);

      const tx = await vm.run([
        vm.sweepToken(deposit, usdc),
        vm.mintTo(deposit.address, usdc, 200_000n),
      ]);

      expect(loggedDeferral(tx)).toBe(true);
      expect(read(tx)).toMatchObject([{ kind: 'deferred', amountHeld: 1_200_000n }]);
    });

    it('reports nothing when the issuer of the token takes the held tokens back', async () => {
      await vm.run([...vm.payToken(deposit.address, usdc, 1_000_000n), vm.freeze(deposit.address, usdc)]);
      const held = await vm.run([vm.sweepToken(deposit, usdc)]);
      const takenBack = { ...held, meta: { ...held.meta, postTokenBalances: [] } };

      expect(read(held)).toMatchObject([{ kind: 'deferred' }]);
      expect(read(takenBack)).toEqual([]);
    });

    it('reports nothing for an empty deposit, a missing token account or a single unit', async () => {
      const oneUnit = await newDepositForUsdc();
      await vm.run(vm.payToken(oneUnit.address, usdc, 1n));

      const tx = await vm.run([
        vm.sweepNative(deposit),
        vm.sweepToken(deposit, usdc),
        vm.sweepToken(oneUnit, usdc),
      ]);

      expect(loggedDeferral(tx)).toBe(false);
      expect(read(tx)).toEqual([]);
    });

    it('does not mistake SOL sent to the token account address for tokens', async () => {
      const tokenAccount = vm.tokenAccount(deposit.address, usdc);

      const tx = await vm.run([
        vm.transferSol(tokenAccount, vm.rentMinimum),
        vm.sweepToken(deposit, usdc),
      ]);

      expect(loggedDeferral(tx)).toBe(false);
      expect(read(tx)).toEqual([]);
    });

    it.each(waysToPay)(
      'reports nothing when SOL and tokens arrive after the empty sweep, by %s',
      async (_way, wrap) => {
        await vm.run(vm.payToken(vm.payerAddress, usdc, 1_000_000n));

        const tx = await vm.run([
          vm.sweepNative(deposit),
          vm.sweepToken(deposit, usdc),
          vm.transferSol(deposit.address, 2_000_000n),
          vm.createTokenAccount(deposit.address, usdc),
          wrap(vm.transferToken(deposit.address, usdc, 1_000_000n)),
        ]);

        expect(loggedDeferral(tx)).toBe(false);
        expect(read(tx)).toEqual([]);
      },
    );

    it('reports the tokens that are held after an empty sweep of the SOL', async () => {
      await vm.run([
        ...vm.payToken(deposit.address, usdc, 1_000_000n),
        vm.freeze(deposit.destination, usdc),
      ]);

      const tx = await vm.run([
        vm.sweepNative(deposit),
        vm.sweepToken(deposit, usdc),
        vm.transferSol(deposit.address, 2_000_000n),
      ]);

      expect(read(tx)).toMatchObject([{ kind: 'deferred', token: { mint: usdc.address } }]);
    });

    it('reports the tokens that are held next to a direct payment', async () => {
      await vm.run([
        ...vm.payToken(vm.payerAddress, usdc, 1_000_000n),
        ...vm.payToken(deposit.address, usdc, 400_000n),
        vm.freeze(deposit.address, usdc),
      ]);

      const tx = await vm.run([
        vm.sweepToken(deposit, usdc),
        vm.payTokenDirect(deposit, usdc, 1_000_000n),
      ]);

      expect(read(tx)).toMatchObject([
        { kind: 'swept', merchantAmount: 995_000n, feeAmount: 5_000n },
        { kind: 'deferred', amountHeld: 400_000n },
      ]);
    });

    it('ignores a record that the calling program wrote', async () => {
      const smallPayment = vm.transferSol(deposit.address, vm.rentMinimum);
      const held = await vm.run([smallPayment, vm.sweepNative(deposit)]);
      const record = held.meta.logMessages.find((line) => line.startsWith('Program data: ')) ?? '';
      const other = newDeposit(await newWallet());
      const empty = await vm.run([
        vm.viaCpi(vm.sweepNative(other)),
        vm.transferSol(other.address, 2_000_000n),
      ]);
      const logMessages = empty.meta.logMessages.flatMap((line) =>
        line === `Program ${PROGRAM_ID} success` ? [line, record] : [line],
      );

      expect(read(held)).toMatchObject([{ kind: 'deferred' }]);
      expect(read({ ...empty, meta: { ...empty.meta, logMessages } })).toEqual([]);
    });

    it('misses SOL that is held when the log is too long to show it', async () => {
      const tx = await vm.run([
        ...Array.from({ length: 45 }, () => vm.emptyMemo()),
        vm.transferSol(deposit.address, vm.rentMinimum),
        vm.sweepNative(deposit),
      ]);

      expect(tx.meta.logMessages).toContain('Log truncated');
      expect(read(tx)).toEqual([]);
    });

    it('reports only the sweep when an empty second one is followed by a payment', async () => {
      await vm.run(vm.payToken(deposit.address, usdc, 1_000_000n));

      const tx = await vm.run([
        vm.sweepToken(deposit, usdc),
        vm.sweepToken(deposit, usdc),
        vm.mintTo(deposit.address, usdc, 200_000n),
      ]);

      expect(loggedDeferral(tx)).toBe(false);
      expect(read(tx)).toMatchObject([{ kind: 'swept', merchantAmount: 995_000n }]);
    });

    it('reports only the sweep when a held deposit is swept later in the transaction', async () => {
      const small = newDeposit(await newWallet());
      await vm.run([vm.transferSol(small.address, vm.rentMinimum)]);

      const tx = await vm.run([
        vm.sweepNative(small),
        vm.transferSol(small.destination, 1_000_000n),
        vm.sweepNative(small),
        vm.transferSol(small.address, vm.rentMinimum),
      ]);
      const fee = (vm.rentMinimum * 50n) / 10_000n;

      expect(loggedDeferral(tx)).toBe(true);
      expect(read(tx)).toMatchObject([
        { kind: 'swept', merchantAmount: vm.rentMinimum - fee, feeAmount: fee },
      ]);
    });
  });
});
