import { digest as digestOf, type DecodedId } from '@zkpay/core';
import type { RegistryClient } from '@zkpay/registry';
import {
  deriveSolanaDepositPda,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/sdk/solana';
import {
  ZkpayInstruction,
  parseZkpayInstruction,
  type ParsedZkpayInstruction,
} from '@zkpay/sdk/solana/sweep';
import {
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  type Instruction,
  type InstructionWithData,
  type ReadonlyUint8Array,
} from '@solana/kit';
import type { Ed25519SignatureResult } from '../kms.js';
import { readPaymentIds } from '../payment-ids.js';
import { SigningPolicyError } from '../policy-error.js';
import type { SigningFamilyDriver } from './contract.js';

const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const LAMPORTS_PER_SIGNATURE = 5_000n;
const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;
const MOST_COMPUTE_UNITS = 1_400_000;

export interface SolanaSweepRequest {
  readonly network: string;
  readonly paymentIds: readonly string[];
  readonly message: Uint8Array;
  /** With the rent of the accounts that it opens. */
  readonly costLamports: bigint;
}

type Message = ReturnType<typeof readMessage>;

export const solanaSigningDriver: SigningFamilyDriver<SolanaSweepRequest, Ed25519SignatureResult> =
  {
    family: 'solana',
    keyEnv: {
      curve: 'ed25519',
      kmsEnvVar: 'KMS_SOLANA_KEY_NAME',
      localEnvVar: 'LOCAL_SOLANA_KEYPAIR_JSON',
      localKeyId: 'local-solana',
    },

    async getAddress({ kms, keyId }): Promise<string> {
      return formatSolanaAddress(await kms.getEd25519PublicKey(keyId));
    },

    async signSweep({ kms, keyId, registry, takeFromDailyCap }, request) {
      const { network, message, costLamports } = request;
      const wallet = formatSolanaAddress(await kms.getEd25519PublicKey(keyId));
      const parsed = readMessage(message, wallet);
      assertSweepsOnly(parsed, request, registry);
      if (costLamports < feeOf(parsed)) {
        throw new SigningPolicyError(
          'solana_cost_understated',
          `The transaction can cost more than ${costLamports.toString(10)} lamports`,
        );
      }
      await takeFromDailyCap(network, wallet, costLamports);
      return kms.signEd25519Message(keyId, message);
    },
  };

function readMessage(bytes: Uint8Array, wallet: string) {
  const { signers, message } = decode(bytes) ?? {};
  if (signers !== 1 || message?.version !== 0 || message.feePayer.address !== wallet) {
    throw new SigningPolicyError(
      'not_our_solana_message',
      'The message is none that our wallet alone pays for and signs',
    );
  }
  return message;
}

function decode(bytes: Uint8Array) {
  try {
    const compiled = getCompiledTransactionMessageDecoder().decode(bytes);
    return {
      signers: compiled.header.numSignerAccounts,
      message: decompileTransactionMessage(compiled),
    };
  } catch {
    return undefined;
  }
}

function assertSweepsOnly(
  { instructions }: Message,
  { network, paymentIds }: SolanaSweepRequest,
  registry: RegistryClient,
): void {
  const programId = registry.getSchemeDeployment(network, 'solana/1')?.anchor;
  if (programId === undefined) {
    throw new SigningPolicyError('unknown_deployment', `No solana/1 program is known on ${network}`);
  }
  const contract = { family: 'solana', network, anchor: parseSolanaAddress(programId) };
  const allowed = new Set(readPaymentIds(paymentIds, contract, registry).map(sweepOf));

  const calls = instructions.filter((call) => call.programAddress !== COMPUTE_BUDGET_PROGRAM);
  if (calls.length === 0) {
    throw new SigningPolicyError('empty_instructions', 'The transaction sweeps nothing');
  }
  for (const call of calls) {
    if (call.programAddress !== programId) {
      throw new SigningPolicyError(
        'disallowed_solana_program',
        `The transaction calls the program ${call.programAddress}`,
      );
    }
    const { accounts, data } = parseSweep(call);
    const sweep = keyOf(accounts.deposit.address, accounts.destination.address, data.digest);
    if (!allowed.has(sweep)) {
      throw new SigningPolicyError(
        'payment_id_mismatch',
        `The sweep to ${accounts.destination.address} matches none of the payment ids`,
      );
    }
  }
}

function parseSweep(call: Instruction): ParsedZkpayInstruction<string> {
  try {
    const parsed = parseZkpayInstruction(
      call as Instruction & InstructionWithData<ReadonlyUint8Array>,
    );
    if (
      parsed.instructionType !== ZkpayInstruction.SweepNative &&
      parsed.instructionType !== ZkpayInstruction.SweepToken
    ) {
      throw new SigningPolicyError('disallowed_solana_ix', 'Our program is asked for no sweep');
    }
    return parsed;
  } catch (err) {
    if (err instanceof SigningPolicyError) throw err;
    throw new SigningPolicyError('disallowed_solana_ix', 'Our program is asked for no sweep');
  }
}

function sweepOf({ fields, payload }: DecodedId): string {
  const { anchor, destination } = fields;
  const digest = digestOf(payload);
  const deposit = deriveSolanaDepositPda(anchor, destination, digest).address;
  return keyOf(deposit, formatSolanaAddress(destination), digest);
}

function keyOf(deposit: string, destination: string, digest: ReadonlyUint8Array): string {
  return `${deposit}:${destination}:${Buffer.from(digest).toString('hex')}`;
}

/** A price without a limit is paid for as many units as a transaction may use. */
function feeOf(message: Message): bigint {
  const price = getTransactionMessageComputeUnitPrice(message) ?? 0n;
  const units = getTransactionMessageComputeUnitLimit(message) ?? MOST_COMPUTE_UNITS;
  const microLamports = price * BigInt(units);
  const priorityFee =
    (microLamports + MICRO_LAMPORTS_PER_LAMPORT - 1n) / MICRO_LAMPORTS_PER_LAMPORT;
  return LAMPORTS_PER_SIGNATURE + priorityFee;
}
