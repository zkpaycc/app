import { bcs } from '@mysten/sui/bcs';
import { messageWithIntent, toSerializedSignature } from '@mysten/sui/cryptography';
import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
import { toBase64 } from '@mysten/sui/utils';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { digest as digestOf, type DecodedId } from '@zkpay/core';
import type { RegistryClient } from '@zkpay/registry';
import {
  formatSuiAddress,
  normalizeSuiAddress,
  parseSuiAddress,
  schemeConstants,
} from '@zkpay/sdk/sui';
import { readPaymentIds } from '../payment-ids.js';
import { SigningPolicyError } from '../policy-error.js';
import type { SigningFamilyDriver } from './contract.js';

export interface SuiSweepRequest {
  readonly network: string;
  readonly paymentIds: readonly string[];
  /** The BCS bytes of its `TransactionData`. */
  readonly transaction: Uint8Array;
}

type Program = ReturnType<typeof readProgram>;
type Command = Program['commands'][number];
type MoveCall = NonNullable<Command['MoveCall']>;
type Argument = MoveCall['arguments'][number];

/** Where each sweep function takes the registry, the destination and the digest. */
const SWEEP_ARGUMENTS: Readonly<Partial<Record<string, readonly number[]>>> = {
  sweep_coins: [0, 2, 3],
  sweep_balance: [0, 3, 4],
};
const SEND_FUNDS = `${normalizeSuiAddress('0x2')}::coin::send_funds`;

export const suiSigningDriver: SigningFamilyDriver<SuiSweepRequest, string> = {
  family: 'sui',
  keyEnv: {
    curve: 'secp256k1',
    kmsEnvVar: 'KMS_SUI_KEY_NAME',
    localEnvVar: 'LOCAL_SUI_PRIVATE_KEY',
    localKeyId: 'local-sui',
  },

  async getAddress({ backend, keyId }): Promise<string> {
    return new Secp256k1PublicKey(await backend.getSecp256k1PublicKey(keyId)).toSuiAddress();
  },

  async signSweep({ backend, keyId, registry, takeFromDailyCap }, request): Promise<string> {
    const { network, transaction } = request;
    const publicKey = new Secp256k1PublicKey(await backend.getSecp256k1PublicKey(keyId));
    const wallet = publicKey.toSuiAddress();
    const program = readProgram(transaction, wallet);
    assertSweepsOnly(program, request, registry);
    await takeFromDailyCap(network, wallet, program.budget);
    const intent = blake2b(messageWithIntent('TransactionData', transaction), { dkLen: 32 });
    const { r, s } = await backend.signSecp256k1Digest(keyId, sha256(intent));
    return toSerializedSignature({
      signatureScheme: 'Secp256k1',
      signature: Uint8Array.from([...r, ...s]),
      publicKey,
    });
  },
};

function readProgram(bytes: Uint8Array, wallet: string) {
  const data = decode(bytes);
  const program = data?.kind.ProgrammableTransaction;
  if (program === undefined || data?.sender !== wallet || data.gasData.owner !== wallet) {
    throw new SigningPolicyError(
      'not_our_sui_transaction',
      'The bytes are no transaction that our wallet sends and pays for',
    );
  }
  return { ...program, wallet, budget: BigInt(data.gasData.budget) };
}

function decode(bytes: Uint8Array) {
  try {
    return bcs.TransactionData.parse(bytes).V1;
  } catch {
    return undefined;
  }
}

function assertSweepsOnly(
  program: Program,
  { network, paymentIds }: SuiSweepRequest,
  registry: RegistryClient,
): void {
  const { anchor, packageId } = registry.getSchemeDeployment(network, 'sui/1') ?? {};
  if (anchor === undefined || packageId === undefined) {
    throw new SigningPolicyError('unknown_deployment', `No sui/1 package is known on ${network}`);
  }
  const contract = { family: 'sui', network, anchor: parseSuiAddress(anchor) };
  const allowed = new Set(readPaymentIds(paymentIds, contract, registry).map(sweepOf));

  const calls = program.commands.filter(
    (command) => !isListOfCoins(command, program) && !paysOurWallet(command, program),
  );
  if (calls.length === 0) {
    throw new SigningPolicyError('empty_sui_transaction', 'The transaction sweeps nothing');
  }
  for (const { $kind, MoveCall: call } of calls) {
    if (call === undefined) {
      throw new SigningPolicyError('disallowed_sui_command', `The transaction has a ${$kind}`);
    }
    if (!allowed.has(parseSweep(call, program, packageId))) {
      throw new SigningPolicyError(
        'payment_id_mismatch',
        'A sweep of the transaction matches none of the payment ids',
      );
    }
  }
}

function isListOfCoins({ MakeMoveVec: list }: Command, program: Program): boolean {
  if (list === undefined) return false;
  return list.elements.every(
    (element) => inputOf(program, element)?.Object?.Receiving !== undefined,
  );
}

function paysOurWallet({ MoveCall: call }: Command, program: Program): boolean {
  if (call === undefined || nameOf(call) !== SEND_FUNDS) return false;
  const recipient = inputOf(program, call.arguments[1])?.Pure?.bytes;
  return recipient === toBase64(parseSuiAddress(program.wallet));
}

function parseSweep(call: MoveCall, program: Program, packageId: string): string {
  const { package: called, module, function: name } = call;
  const positions = SWEEP_ARGUMENTS[name];
  const isOurs =
    called === normalizeSuiAddress(packageId) && module === schemeConstants().registryModule;
  if (!isOurs || positions === undefined) {
    throw new SigningPolicyError(
      'disallowed_sui_function',
      `The transaction calls ${nameOf(call)}`,
    );
  }
  return keyOf(
    positions.map((position) => {
      const input = inputOf(program, call.arguments[position]);
      return input?.Object?.SharedObject?.objectId ?? input?.Pure?.bytes;
    }),
  );
}

function inputOf({ inputs }: Program, argument: Argument | undefined) {
  return argument?.Input === undefined ? undefined : inputs[argument.Input];
}

function nameOf({ package: called, module, function: name }: MoveCall): string {
  return `${called}::${module}::${name}`;
}

function sweepOf({ fields, payload }: DecodedId): string {
  return keyOf([
    formatSuiAddress(fields.anchor),
    toBase64(fields.destination),
    bcs.byteVector().serialize(digestOf(payload)).toBase64(),
  ]);
}

function keyOf(parts: readonly (string | undefined)[]): string {
  return parts.join(':');
}
