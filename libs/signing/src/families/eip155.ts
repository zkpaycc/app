import { secp256k1 } from '@noble/curves/secp256k1.js';
import { digest as digestOf, type DecodedId } from '@zkpay/core';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/chains/evm/sweep';
import type { RegistryClient } from '@zkpay/registry';
import {
  bytesToHex,
  decodeFunctionData,
  hexToBytes,
  keccak256,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from 'viem';
import { publicKeyToAddress } from 'viem/accounts';
import { readPaymentIds } from '../payment-ids.js';
import { SigningPolicyError } from '../policy-error.js';
import type { FamilyKeyContext, FamilySigningContext, SigningFamilyDriver } from './contract.js';

const GWEI = 1_000_000_000n;
export const HIGHEST_FEE_PER_GAS = 500n * GWEI;
export const CANCEL_GAS = 21_000n;

export function highestFeePerGasFor(registry: RegistryClient, network: string): bigint {
  const configured = registry.getNetwork(network)?.fees?.['maxFeePerGas'];
  if (typeof configured === 'string' && /^[1-9][0-9]*$/.test(configured)) {
    return BigInt(configured);
  }
  if (typeof configured === 'number' && Number.isInteger(configured) && configured > 0) {
    return BigInt(configured);
  }
  return HIGHEST_FEE_PER_GAS;
}

export interface Eip155ReplacementContext {
  readonly network: string;
  readonly signerAddress: Address;
  readonly status: string;
  readonly nonce: bigint;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface Eip155SweepRequest {
  readonly network: string;
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  readonly nonce: bigint;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly paymentIds: readonly string[];
  readonly replaces?: Eip155ReplacementContext;
}

export type Eip155EvacuationRequest = Omit<Eip155SweepRequest, 'data' | 'paymentIds' | 'replaces'>;

export interface Eip155CancelRequest {
  readonly network: string;
  readonly nonce: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly replaces: Eip155ReplacementContext;
}

export interface SignedEip155Tx {
  readonly rawTxHex: Hex;
  readonly txHash: Hex;
  readonly signerAddress: Address;
}

type SweepTarget = Readonly<Record<'destination' | 'digest', Hex>>;

export const eip155SigningDriver: SigningFamilyDriver<
  Eip155SweepRequest,
  SignedEip155Tx,
  Address,
  Eip155CancelRequest,
  Eip155EvacuationRequest
> = {
  family: 'eip155',
  keyEnv: {
    curve: 'secp256k1',
    kmsEnvVar: 'KMS_EVM_KEY_NAME',
    localEnvVar: 'LOCAL_EVM_PRIVATE_KEY',
    localKeyId: 'local-eip155',
  },

  async getAddress(ctx): Promise<Address> {
    return addressOf(await ctx.kms.getSecp256k1PublicKey(ctx.keyId));
  },

  async signSweep(ctx, request): Promise<SignedEip155Tx> {
    const { network, maxFeePerGas, replaces } = request;
    const signerAddress = addressOf(await ctx.kms.getSecp256k1PublicKey(ctx.keyId));
    const feeCapLimit = highestFeePerGasFor(ctx.registry, network);
    assertSweepsOnly(request, ctx.registry);
    assertFee(maxFeePerGas, feeCapLimit);
    if (replaces !== undefined) assertReplaces(replaces, request, signerAddress);
    await ctx.takeFromDailyCap(network, signerAddress, addedCostOf(request));
    return signTransaction(ctx, request, signerAddress);
  },

  signCancel: signEip155Cancel,
  signEvacuate: signEip155Evacuation,
};

function addressOf(compressedPublicKey: Uint8Array): Address {
  const uncompressed = secp256k1.Point.fromBytes(compressedPublicKey).toBytes(false);
  return publicKeyToAddress(bytesToHex(uncompressed));
}

/** Only one of a transaction and its replacement is mined, so the second adds the difference. */
function addedCostOf({ gas, maxFeePerGas, replaces }: Eip155SweepRequest): bigint {
  const cost = gas * maxFeePerGas;
  const counted = replaces === undefined ? 0n : replaces.gas * replaces.maxFeePerGas;
  return cost > counted ? cost - counted : 0n;
}

function assertSweepsOnly(
  { network, to, value, data, paymentIds }: Eip155SweepRequest,
  registry: RegistryClient,
): void {
  const factory = registry.getSchemeDeployment(network, 'eip155/1')?.anchor;
  if (factory === undefined) {
    throw new SigningPolicyError('unknown_deployment', `No eip155/1 factory is known on ${network}`);
  }
  if (to.toLowerCase() !== factory.toLowerCase()) {
    throw new SigningPolicyError('target_not_factory', `The transaction calls the contract ${to}`);
  }
  if (value !== 0n) {
    throw new SigningPolicyError('nonzero_value', 'The transaction sends money along');
  }

  const contract = { family: 'eip155', network, anchor: hexToBytes(factory as Hex) };
  const allowed = new Set(
    readPaymentIds(paymentIds, contract, registry).map((id) => keyOf(sweepOf(id))),
  );
  const sweeps = decodeSweeps(data);
  if (sweeps.length === 0) {
    throw new SigningPolicyError('empty_batch', 'The transaction sweeps nothing');
  }
  for (const sweep of sweeps) {
    if (!allowed.has(keyOf(sweep))) {
      throw new SigningPolicyError(
        'payment_id_mismatch',
        `The sweep of ${sweep.digest} to ${sweep.destination} matches none of the payment ids`,
      );
    }
  }
}

function decodeSweeps(data: Hex): readonly SweepTarget[] {
  const call = decodeCall(data);
  if (call?.functionName === 'sweepMany') return call.args[0];
  if (call?.functionName === 'sweep') {
    const [destination, digest] = call.args;
    return [{ destination, digest }];
  }
  throw new SigningPolicyError('disallowed_selector', 'Our contract is asked for no sweep');
}

function decodeCall(data: Hex) {
  try {
    return decodeFunctionData({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, data });
  } catch {
    return undefined;
  }
}

function sweepOf({ fields, payload }: DecodedId): SweepTarget {
  return { destination: bytesToHex(fields.destination), digest: bytesToHex(digestOf(payload)) };
}

function keyOf({ destination, digest }: SweepTarget): string {
  return `${destination}:${digest}`.toLowerCase();
}

function assertFee(maxFeePerGas: bigint, cap = HIGHEST_FEE_PER_GAS): void {
  if (maxFeePerGas > cap) {
    throw new SigningPolicyError(
      'fee_cap_exceeded',
      `${maxFeePerGas.toString(10)} wei for a unit of gas is more than we pay`,
    );
  }
}

function assertReplaces(
  previous: Eip155ReplacementContext,
  next: Pick<Eip155SweepRequest, 'network' | 'nonce' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>,
  signerAddress: Address,
  allowedStatuses: readonly string[] = ['broadcast'],
): void {
  const { network, signerAddress: signer, status, nonce } = previous;
  if (!allowedStatuses.includes(status)) {
    throw new SigningPolicyError(
      'replace_not_broadcast',
      `The transaction to replace is ${status}, not ${allowedStatuses.join(' or ')}`,
    );
  }
  if (network !== next.network || signer.toLowerCase() !== signerAddress.toLowerCase()) {
    throw new SigningPolicyError(
      'replace_mismatch',
      'The transaction to replace has another network or signer',
    );
  }
  if (nonce !== next.nonce) {
    throw new SigningPolicyError(
      'replace_nonce_mismatch',
      `The transaction to replace has nonce ${nonce.toString(10)}, not ${next.nonce.toString(10)}`,
    );
  }
  if (
    next.maxFeePerGas < raisedByAnEighth(previous.maxFeePerGas) ||
    next.maxPriorityFeePerGas < raisedByAnEighth(previous.maxPriorityFeePerGas)
  ) {
    throw new SigningPolicyError(
      'replace_bump_too_small',
      'A replacement has to offer an eighth more, in the fee and in the tip',
    );
  }
}

function raisedByAnEighth(price: bigint): bigint {
  return (price * 9n + 7n) / 8n;
}

async function signEip155Cancel(
  ctx: FamilySigningContext,
  request: Eip155CancelRequest,
): Promise<SignedEip155Tx> {
  const signerAddress = addressOf(await ctx.kms.getSecp256k1PublicKey(ctx.keyId));
  assertFee(request.maxFeePerGas, highestFeePerGasFor(ctx.registry, request.network));
  assertReplaces(request.replaces, request, signerAddress, ['broadcast', 'signed']);
  const cost = CANCEL_GAS * request.maxFeePerGas;
  const counted = request.replaces.gas * request.replaces.maxFeePerGas;
  const added = cost > counted ? cost - counted : 0n;
  await ctx.takeFromDailyCap(request.network, signerAddress, added);
  return signTransaction(
    ctx,
    {
      network: request.network,
      to: signerAddress,
      value: 0n,
      data: '0x',
      nonce: request.nonce,
      gas: CANCEL_GAS,
      maxFeePerGas: request.maxFeePerGas,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas,
    },
    signerAddress,
  );
}

/** The daily cap does not hold it back, as a rescue cannot wait for tomorrow. */
async function signEip155Evacuation(
  ctx: FamilyKeyContext,
  request: Eip155EvacuationRequest,
  evacuateTo: string | undefined,
): Promise<SignedEip155Tx> {
  assertEvacuates(request, evacuateTo);
  assertFee(request.maxFeePerGas, HIGHEST_FEE_PER_GAS);
  const signerAddress = addressOf(await ctx.kms.getSecp256k1PublicKey(ctx.keyId));
  return signTransaction(ctx, { ...request, data: '0x' }, signerAddress);
}

function assertEvacuates(
  { to, value }: Eip155EvacuationRequest,
  evacuateTo: string | undefined,
): void {
  if (evacuateTo === undefined) {
    throw new SigningPolicyError(
      'evacuate_disabled',
      'SIGNER_EVACUATE_TO is unset; evacuate transfers are refused',
    );
  }
  if (to.toLowerCase() !== evacuateTo.toLowerCase()) {
    throw new SigningPolicyError(
      'evacuate_target_mismatch',
      'Evacuate destination does not match configured SIGNER_EVACUATE_TO',
    );
  }
  if (value <= 0n) {
    throw new SigningPolicyError('evacuate_zero_value', 'Evacuate transfer value must be positive');
  }
}

async function signTransaction(
  { kms, keyId }: FamilyKeyContext,
  request: Omit<Eip155SweepRequest, 'paymentIds' | 'replaces'>,
  signerAddress: Address,
): Promise<SignedEip155Tx> {
  const transaction: TransactionSerializableEIP1559 = {
    type: 'eip1559',
    chainId: Number(request.network.slice('eip155:'.length)),
    nonce: Number(request.nonce),
    to: request.to,
    value: request.value,
    data: request.data,
    gas: request.gas,
    maxFeePerGas: request.maxFeePerGas,
    maxPriorityFeePerGas: request.maxPriorityFeePerGas,
  };
  const unsignedHex = serializeTransaction(transaction);
  const { r, s, recovery } = await kms.signSecp256k1Digest(
    keyId,
    keccak256(unsignedHex, 'bytes'),
  );
  const rawTxHex = serializeTransaction(transaction, {
    r: bytesToHex(r),
    s: bytesToHex(s),
    yParity: recovery,
  });
  return { rawTxHex, txHash: keccak256(rawTxHex), signerAddress };
}
