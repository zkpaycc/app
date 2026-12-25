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
  LocalDevKeyBackend,
  SigningService,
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

interface Sweep {
  readonly id: string;
  readonly instruction: Instruction;
}

describe('signing a Solana sweep', () => {
  const backend = new LocalDevKeyBackend({
    ed25519Seeds: { ours: randomBytes(32) },
    nodeEnv: 'test',
  });
  const createSigning = (leftToday = DAILY_LIMIT): SigningService =>
    new SigningService({
      backend,
      registry,
      solanaKeyId: 'ours',
      dailyGasCap: new DailyGasCap({
        caps: { [NETWORK]: DAILY_LIMIT },
        readSpent: (_, signer) => Promise.resolve(signer === wallet ? DAILY_LIMIT - leftToday : 0n),
      }),
    });
  const signing = createSigning();
  let wallet: Address;
  let sweep: Sweep;

  beforeAll(async () => {
    wallet = address(await signing.getSolanaSignerAddress());
    sweep = await sweepOf(randomAddress());
  });

  async function sweepOf(destination: Address): Promise<Sweep> {
    const { id, deposit } = await mintId(
      { network: 'solana-devnet', asset: 'SOL' },
      { destination },
    );
    return {
      id,
      instruction: getSweepNativeInstruction(
        {
          deposit: address(deposit.address),
          destination,
          treasury,
          digest: digestOf(decodeId(id).payload),
        },
        { programAddress },
      ),
    };
  }

  function encode(
    instructions: readonly Instruction[],
    budget: { readonly units?: number; readonly price?: bigint; readonly payer?: Address } = {},
  ): Uint8Array {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(budget.payer ?? wallet, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: randomAddress() as string as Blockhash, lastValidBlockHeight: 1n },
          m,
        ),
      (m) => setTransactionMessageComputeUnitLimit(budget.units, m),
      (m) => setTransactionMessageComputeUnitPrice(budget.price, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    return Uint8Array.from(
      getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)),
    );
  }

  const request = (change: Partial<SolanaSweepRequest> = {}): SolanaSweepRequest => ({
    network: NETWORK,
    paymentIds: [sweep.id],
    message: encode([sweep.instruction]),
    costLamports: COST,
    ...change,
  });

  const refusalOf = (
    change: Partial<SolanaSweepRequest>,
    signer: SigningService = signing,
  ): Promise<unknown> =>
    signer.signSolanaSweep(request(change)).then(
      () => 'signed',
      (error: unknown) => (error as { readonly code?: string }).code ?? error,
    );

  it('signs exactly the bytes of the message', async () => {
    const signed = request();
    const { signature, publicKey } = await signing.signSolanaSweep(signed);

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
    const destination = randomAddress();
    const { id, deposit } = await mintId(
      { network: 'solana-devnet', asset: 'USDC' },
      { destination },
    );
    const instruction = getSweepTokenInstruction(
      {
        sweeper: createNoopSigner(wallet),
        deposit: address(deposit.address),
        depositTokenAccount: randomAddress(),
        mint: randomAddress(),
        destination,
        destinationAta: randomAddress(),
        treasuryAta: randomAddress(),
        tokenProgram: address(TOKEN_PROGRAM_ID),
        digest: digestOf(decodeId(id).payload),
      },
      { programAddress },
    );

    expect(await refusalOf({ paymentIds: [id], message: encode([instruction]) })).toBe('signed');
  });

  describe('refuses a message', () => {
    it('that calls another program next to the sweep', async () => {
      const others = [SYSTEM_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID];
      const refusals = others.map((program) => {
        const call = { programAddress: address(program), accounts: [], data: Uint8Array.of(2) };
        return refusalOf({ message: encode([sweep.instruction, call]) });
      });

      expect(await Promise.all(refusals)).toEqual(others.map(() => 'disallowed_solana_program'));
    });

    it('that asks our program for something else', async () => {
      const instruction = { ...sweep.instruction, data: Uint8Array.of(2, ...randomBytes(32)) };

      expect(await refusalOf({ message: encode([instruction]) })).toBe('disallowed_solana_ix');
    });

    it('that sweeps a payment it does not name', async () => {
      const other = await sweepOf(randomAddress());

      expect(await refusalOf({ message: encode([sweep.instruction, other.instruction]) })).toBe(
        'payment_id_mismatch',
      );
    });

    it.each([
      ['another deposit', 0],
      ['another destination', 1],
    ])('that sweeps a payment with %s', async (_, position) => {
      const accounts = (sweep.instruction.accounts ?? []).map((account, index) =>
        index === position ? { ...account, address: randomAddress() } : account,
      );

      expect(await refusalOf({ message: encode([{ ...sweep.instruction, accounts }]) })).toBe(
        'payment_id_mismatch',
      );
    });

    it('that sweeps a payment with another digest', async () => {
      const [tag = 0] = sweep.instruction.data ?? [];
      const instruction = { ...sweep.instruction, data: Uint8Array.of(tag, ...randomBytes(32)) };

      expect(await refusalOf({ message: encode([instruction]) })).toBe('payment_id_mismatch');
    });

    it('that sweeps nothing', async () => {
      expect(await refusalOf({ message: encode([]) })).toBe('empty_instructions');
    });

    it('that another wallet pays for', async () => {
      expect(
        await refusalOf({ message: encode([sweep.instruction], { payer: randomAddress() }) }),
      ).toBe('not_our_solana_message');
    });

    it('that somebody else has to sign as well', async () => {
      const cosigner = createNoopSigner(randomAddress());
      const accounts = [
        ...(sweep.instruction.accounts ?? []),
        { address: cosigner.address, role: AccountRole.READONLY_SIGNER },
      ];
      const instruction = addSignersToInstruction([cosigner], { ...sweep.instruction, accounts });

      expect(await refusalOf({ message: encode([instruction]) })).toBe('not_our_solana_message');
    });

    it('that is none', async () => {
      expect(await refusalOf({ message: randomBytes(64) })).toBe('not_our_solana_message');
    });

    it('that costs more than its caller says', async () => {
      const message = encode([sweep.instruction], { units: 100_000, price: 10_000n });

      expect(await refusalOf({ message, costLamports: 5_999n })).toBe('solana_cost_understated');
      expect(await refusalOf({ message, costLamports: 6_000n })).toBe('signed');
    });

    it('that offers a price for units it does not limit', async () => {
      const message = encode([sweep.instruction], { price: 10_000n });

      expect(await refusalOf({ message, costLamports: 18_999n })).toBe('solana_cost_understated');
      expect(await refusalOf({ message, costLamports: 19_000n })).toBe('signed');
    });
  });

  it('refuses a payment that the program does not serve', async () => {
    const { fields } = decodeId(sweep.id);
    const other = encodeId({ ...fields, anchor: randomBytes(32) });

    expect(await refusalOf({ paymentIds: [other] })).toBe('payment_id_anchor_mismatch');
  });

  it('refuses what would pass the daily limit', async () => {
    expect(await refusalOf({}, createSigning(COST))).toBe('signed');
    expect(await refusalOf({}, createSigning(COST - 1n))).toBe('daily_gas_cap_exceeded');
  });
});
