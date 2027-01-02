import { randomBytes } from 'node:crypto';
import {
  AccountRole,
  address,
  addSignersToInstruction,
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  createNoopSigner,
  createTransactionMessage,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signatureBytes,
  verifySignature,
  type AccountMeta,
  type Address,
  type Blockhash,
  type Instruction,
} from '@solana/kit';
import { decodeId, digest as digestOf, encodeId } from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  formatSolanaAddress,
} from '@zkpay/chains/solana';
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getSweepNativeInstruction,
  getSweepTokenInstruction,
} from '@zkpay/chains/solana/sweep';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DailyGasCap,
  LocalKms,
  SigningService,
  solanaSigningDriver,
  type SolanaSweepRequest,
} from '../index.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const DAILY_LIMIT = 1_000_000n;
const COST = 5_000n;

const registry = createRegistryClient(getSnapshot());
const deployment = registry.getSchemeDeployment(NETWORK, 'solana/1');
if (deployment?.treasury === undefined) throw new Error(`No program is deployed on ${NETWORK}`);
const programAddress = address(deployment.anchor);
const treasury = address(deployment.treasury);

const randomAddress = (): Address => address(formatSolanaAddress(randomBytes(32)));

interface MessageOptions {
  readonly version?: 0 | 'legacy';
  readonly payer?: Address;
  readonly units?: number;
  readonly price?: bigint;
}

interface Sweep {
  readonly id: string;
  readonly deposit: Address;
  readonly destination: Address;
  readonly digest: Uint8Array;
}

interface Token {
  readonly mint: Address;
  readonly destinationAta: Address;
}

describe('signing a Solana sweep', () => {
  const kms = new LocalKms({
    ed25519Seeds: { ours: randomBytes(32) },
    nodeEnv: 'test',
  });
  const createSigning = (leftToday = DAILY_LIMIT): SigningService =>
    new SigningService({
      kms,
      registry,
      familyKeyIds: { solana: 'ours' },
      dailyGasCap: new DailyGasCap({
        caps: { [NETWORK]: DAILY_LIMIT },
        readSpent: (_, signer) => Promise.resolve(signer === wallet ? DAILY_LIMIT - leftToday : 0n),
      }),
    });
  const signing = createSigning();
  let wallet: Address;
  let sweep: Sweep;

  beforeAll(async () => {
    wallet = address(await signing.getAddress(solanaSigningDriver));
    sweep = await mintSweep('SOL');
  });

  async function mintSweep(asset: string): Promise<Sweep> {
    const destination = randomAddress();
    const { id, deposit } = await mintId({ network: 'solana-devnet', asset }, { destination });
    return {
      id,
      deposit: address(deposit.address),
      destination,
      digest: digestOf(decodeId(id).payload),
    };
  }

  function sweeping(change: Partial<Sweep> = {}): Instruction {
    const { deposit, destination, digest } = { ...sweep, ...change };
    return getSweepNativeInstruction(
      { deposit, destination, treasury, digest },
      { programAddress },
    );
  }

  const newToken = (): Token => ({ mint: randomAddress(), destinationAta: randomAddress() });

  function sweepingToken({ mint, destinationAta }: Token): Instruction {
    const { deposit, destination, digest } = sweep;
    return getSweepTokenInstruction(
      {
        deposit,
        depositTokenAccount: randomAddress(),
        mint,
        destination,
        destinationAta,
        treasuryAta: randomAddress(),
        tokenProgram: address(TOKEN_PROGRAM_ID),
        digest,
      },
      { programAddress },
    );
  }

  const opening = ({ mint, destinationAta }: Token): Instruction =>
    getCreateAssociatedTokenIdempotentInstruction({
      payer: wallet,
      ata: destinationAta,
      owner: sweep.destination,
      mint,
      tokenProgram: address(TOKEN_PROGRAM_ID),
    });

  function encode(
    instructions: readonly Instruction[],
    { version = 0, payer = wallet, units, price }: MessageOptions = {},
  ): Uint8Array {
    const message = pipe(
      createTransactionMessage({ version }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: randomAddress() as string as Blockhash, lastValidBlockHeight: 1n },
          m,
        ),
      (m) => setTransactionMessageComputeUnitLimit(units, m),
      (m) => setTransactionMessageComputeUnitPrice(price, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    return Uint8Array.from(
      getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)),
    );
  }

  const request = (change: Partial<SolanaSweepRequest> = {}): SolanaSweepRequest => ({
    network: NETWORK,
    paymentIds: [sweep.id],
    message: encode([sweeping()]),
    costLamports: COST,
    ...change,
  });

  const outcomeOf = (
    change: Partial<SolanaSweepRequest>,
    signer: SigningService = signing,
  ): Promise<unknown> =>
    signer.signSweep(solanaSigningDriver, request(change)).then(
      () => 'signed',
      (error: unknown) => (error as { readonly code?: string }).code ?? error,
    );

  it('signs exactly the bytes of the message', async () => {
    const signed = request();
    const { signature, publicKey } = await signing.signSweep(solanaSigningDriver, signed);

    expect(formatSolanaAddress(publicKey)).toBe(wallet);
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(wallet),
        signatureBytes(signature),
        signed.message,
      ),
    ).toBe(true);
  });

  describe('of a token', () => {
    let token: Token;

    beforeEach(() => {
      token = newToken();
    });

    it('signs it', async () => {
      expect(await outcomeOf({ message: encode([sweepingToken(token)]) })).toBe('signed');
    });

    it('lets each sweep open the account of the merchant', async () => {
      const other = newToken();
      const message = encode([
        opening(token),
        sweepingToken(token),
        opening(other),
        sweepingToken(other),
      ]);

      expect(await outcomeOf({ message })).toBe('signed');
    });

    describe('refuses to open', () => {
      const changing =
        (change: (accounts: readonly AccountMeta[]) => readonly AccountMeta[]) =>
        (call: Instruction): Instruction => ({ ...call, accounts: change(call.accounts ?? []) });
      const replacing = (position: number) =>
        changing((accounts) =>
          accounts.with(position, { address: randomAddress(), role: AccountRole.WRITABLE }),
        );
      const withData =
        (...data: number[]) =>
        (call: Instruction): Instruction => ({ ...call, data: Uint8Array.from(data) });

      it.each([
        ['at the cost of another wallet', replacing(0)],
        ['another account', replacing(1)],
        ['the account of another owner', replacing(2)],
        ['the account of another mint', replacing(3)],
        ['it through another system program', replacing(4)],
        ['it through another token program', replacing(5)],
        [
          'it with one account more',
          changing((accounts) => [
            ...accounts,
            { address: randomAddress(), role: AccountRole.READONLY },
          ]),
        ],
        ['it with one account less', changing((accounts) => accounts.slice(0, 5))],
        ['it through another program', (call) => ({ ...call, programAddress: randomAddress() })],
        ['it with Create, which fails for an open account', withData(0)],
        ['it with Create in its form without data', withData()],
        ['it with RecoverNested', withData(2)],
        ['it with more data', withData(1, 0)],
      ])('%s', async (_, change) => {
        const message = encode([change(opening(token)), sweepingToken(token)]);

        expect(await outcomeOf({ message })).toBe('disallowed_solana_program');
      });

      it('it twice', async () => {
        const message = encode([opening(token), opening(token), sweepingToken(token)]);

        expect(await outcomeOf({ message })).toBe('disallowed_solana_program');
      });

      it('it for a sweep of the native coin', async () => {
        const message = encode([opening(token), sweeping()]);

        expect(await outcomeOf({ message })).toBe('disallowed_solana_program');
      });

      it('it for no sweep', async () => {
        expect(await outcomeOf({ message: encode([opening(token)]) })).toBe(
          'disallowed_solana_program',
        );
      });
    });
  });

  describe('refuses a message', () => {
    it.each([
      ['system', SYSTEM_PROGRAM_ID],
      ['associated token', ASSOCIATED_TOKEN_PROGRAM_ID],
      ['token', TOKEN_PROGRAM_ID],
    ])('that calls the %s program next to the sweep', async (_, program) => {
      const call = { programAddress: address(program), accounts: [], data: Uint8Array.of(2) };

      expect(await outcomeOf({ message: encode([sweeping(), call]) })).toBe(
        'disallowed_solana_program',
      );
    });

    it.each([
      ['a price with a byte too many', Uint8Array.of(3, 0, 0, 0, 0, 1, 0, 0, 0, 0)],
      ['a unit limit with a byte too many', Uint8Array.of(2, 0, 0, 1, 0, 0)],
      ['a heap size', Uint8Array.of(1, 0, 0, 4, 0)],
    ])('that sets %s', async (_, data) => {
      const budget = {
        programAddress: address('ComputeBudget111111111111111111111111111111'),
        data,
      };

      expect(await outcomeOf({ message: encode([budget, sweeping()]) })).toBe(
        'disallowed_solana_ix',
      );
    });

    it('that asks our program for something else', async () => {
      const instruction = { ...sweeping(), data: Uint8Array.of(3, ...randomBytes(32)) };

      expect(await outcomeOf({ message: encode([instruction]) })).toBe('disallowed_solana_ix');
    });

    it('that pays from our wallet instead of sweeping', async () => {
      const [, ...accounts] = sweepingToken(newToken()).accounts ?? [];
      const instruction = {
        programAddress,
        accounts: [
          { address: wallet, role: AccountRole.READONLY_SIGNER },
          { address: sweep.deposit, role: AccountRole.READONLY },
          ...accounts,
        ],
        data: Uint8Array.of(2, ...sweep.digest, 1, 0, 0, 0, 0, 0, 0, 0),
      };

      expect(await outcomeOf({ message: encode([instruction]) })).toBe('disallowed_solana_ix');
    });

    it('that sweeps a payment it does not name', async () => {
      const other = await mintSweep('SOL');

      expect(await outcomeOf({ message: encode([sweeping(), sweeping(other)]) })).toBe(
        'payment_id_mismatch',
      );
    });

    it.each([
      ['deposit', () => ({ deposit: randomAddress() })],
      ['destination', () => ({ destination: randomAddress() })],
      ['digest', () => ({ digest: randomBytes(32) })],
    ])('that sweeps a payment with another %s', async (_, change) => {
      expect(await outcomeOf({ message: encode([sweeping(change())]) })).toBe(
        'payment_id_mismatch',
      );
    });

    it('that sweeps nothing', async () => {
      expect(await outcomeOf({ message: encode([]) })).toBe('empty_instructions');
    });

    it('that another wallet pays for', async () => {
      const message = encode([sweeping()], { payer: randomAddress() });

      expect(await outcomeOf({ message })).toBe('not_our_solana_message');
    });

    it('that somebody else has to sign as well', async () => {
      const cosigner = createNoopSigner(randomAddress());
      const own = sweeping();
      const accounts = [
        ...(own.accounts ?? []),
        { address: cosigner.address, role: AccountRole.READONLY_SIGNER },
      ];
      const instruction = addSignersToInstruction([cosigner], { ...own, accounts });

      expect(await outcomeOf({ message: encode([instruction]) })).toBe('not_our_solana_message');
    });

    it('in the format before version 0', async () => {
      const message = encode([sweeping()], { version: 'legacy' });

      expect(await outcomeOf({ message })).toBe('not_our_solana_message');
    });

    it('that is none', async () => {
      expect(await outcomeOf({ message: randomBytes(64) })).toBe('not_our_solana_message');
    });

    it('that costs more than its caller says', async () => {
      const message = encode([sweeping()], { units: 100_000, price: 10_000n });

      expect(await outcomeOf({ message, costLamports: 5_999n })).toBe('solana_cost_understated');
      expect(await outcomeOf({ message, costLamports: 6_000n })).toBe('signed');
    });

    it('that offers a price for units it does not limit', async () => {
      const message = encode([sweeping()], { price: 10_000n });

      expect(await outcomeOf({ message, costLamports: 18_999n })).toBe('solana_cost_understated');
      expect(await outcomeOf({ message, costLamports: 19_000n })).toBe('signed');
    });
  });

  it('refuses a payment that the program does not serve', async () => {
    const { fields } = decodeId(sweep.id);
    const other = encodeId({ ...fields, anchor: randomBytes(32) });

    expect(await outcomeOf({ paymentIds: [other] })).toBe('payment_id_anchor_mismatch');
  });

  it('refuses what would pass the daily limit', async () => {
    expect(await outcomeOf({}, createSigning(COST))).toBe('signed');
    expect(await outcomeOf({}, createSigning(COST - 1n))).toBe('daily_gas_cap_exceeded');
  });
});
