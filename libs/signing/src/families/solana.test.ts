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
} from '@zkpay/sdk/solana';
import { getSweepNativeInstruction, getSweepTokenInstruction } from '@zkpay/sdk/solana/sweep';
import { beforeAll, describe, expect, it } from 'vitest';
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
if (deployment === undefined) throw new Error(`No program is deployed on ${NETWORK}`);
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

  it('signs the sweep of a token', async () => {
    const { id, deposit, destination, digest } = await mintSweep('USDC');
    const instruction = getSweepTokenInstruction(
      {
        sweeper: createNoopSigner(wallet),
        deposit,
        depositTokenAccount: randomAddress(),
        mint: randomAddress(),
        destination,
        destinationAta: randomAddress(),
        treasuryAta: randomAddress(),
        tokenProgram: address(TOKEN_PROGRAM_ID),
        digest,
      },
      { programAddress },
    );

    expect(await outcomeOf({ paymentIds: [id], message: encode([instruction]) })).toBe('signed');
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

    it('that asks our program for something else', async () => {
      const instruction = { ...sweeping(), data: Uint8Array.of(2, ...randomBytes(32)) };

      expect(await outcomeOf({ message: encode([instruction]) })).toBe('disallowed_solana_ix');
    });

    it('that calls pay_native (0x02) on our program', async () => {
      const data = new Uint8Array(41);
      data[0] = 2;
      const { deposit, destination } = await mintSweep('SOL');
      const instruction = {
        programAddress,
        accounts: [
          { address: wallet, role: AccountRole.WRITABLE_SIGNER },
          { address: deposit, role: AccountRole.READONLY },
          { address: destination, role: AccountRole.WRITABLE },
          { address: randomAddress(), role: AccountRole.WRITABLE },
          { address: address(SYSTEM_PROGRAM_ID), role: AccountRole.READONLY },
        ],
        data,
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
