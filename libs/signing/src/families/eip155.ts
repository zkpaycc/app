import {
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  toCaip2,
} from '@zkpay/core';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/family-evm/sweep';
import type { RegistryClient } from '@zkpay/registry';
import {
  decodeFunctionData,
  keccak256,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from 'viem';
import { SigningPolicyError } from '../policy-error.js';
import type { SigningFamilyDriver } from './contract.js';

function eip155AddressToLower(address: string): string {
  return address.toLowerCase();
}

export interface Eip155ReplacementContext {
  readonly network: string;
  readonly signerAddress: Address;
  readonly status: string;
  readonly nonce: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface Eip155SweepTxRequest {
  readonly network: string;
  readonly chainId: number;
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
  readonly nonce: bigint;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly paymentIds: readonly string[];
  readonly maxFeePerGasCapWei: bigint;
  readonly replaces?: Eip155ReplacementContext;
  readonly signerAddress: Address;
}

export type UnsignedEip155SweepTxRequest = Omit<Eip155SweepTxRequest, 'signerAddress'>;

export interface Eip155EvacuateTxRequest {
  readonly network: string;
  readonly chainId: number;
  readonly to: Address;
  readonly value: bigint;
  readonly nonce: bigint;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGasCapWei: bigint;
}

export interface SignedEip155Tx {
  readonly rawTxHex: Hex;
  readonly txHash: Hex;
  readonly signerAddress: Address;
  readonly unsignedHex: Hex;
}

/**
 * Strictly validates an unsigned `eip155/1` sweep transaction (`SWP-03`):
 * - `to` matches the registry's `eip155/1` factory anchor for `network`.
 * - `value === 0n`.
 * - Calldata decodes strictly as `sweep` or `sweepMany` on `ZKPAY_DEPOSIT_FACTORY_ABI`.
 * - Every `(destination, digest)` in the calldata matches one of `paymentIds` decoded locally.
 * - `maxFeePerGas <= maxFeePerGasCapWei`.
 * - On fee-bump replacement: same key, same network, replaced tx is `broadcast`, same nonce,
 *   and both fee fields bumped by at least +12.5%.
 */
export function validateEip155SweepTx(
  req: Eip155SweepTxRequest,
  registry: RegistryClient,
): { readonly maxGasCostWei: bigint } {
  const deployment = registry.getSchemeDeployment(req.network, 'eip155/1');
  if (deployment === undefined) {
    throw new SigningPolicyError(
      'unknown_deployment',
      `No eip155/1 deployment in pinned registry for ${req.network}`,
    );
  }
  const pinnedFactoryLower = eip155AddressToLower(deployment.anchor);
  if (eip155AddressToLower(req.to) !== pinnedFactoryLower) {
    throw new SigningPolicyError(
      'target_not_factory',
      `Transaction target ${req.to} does not match pinned factory ${deployment.anchor}`,
    );
  }
  if (req.value !== 0n) {
    throw new SigningPolicyError('nonzero_value', 'EVM sweep transaction must have value = 0');
  }
  if (req.maxFeePerGas > req.maxFeePerGasCapWei) {
    throw new SigningPolicyError(
      'fee_cap_exceeded',
      `maxFeePerGas ${req.maxFeePerGas.toString(10)} exceeds cap ${req.maxFeePerGasCapWei.toString(10)}`,
    );
  }

  if (req.replaces !== undefined) {
    const prev = req.replaces;
    if (prev.status !== 'broadcast') {
      throw new SigningPolicyError(
        'replace_not_broadcast',
        `Cannot replace tx in status "${prev.status}"`,
      );
    }
    if (
      prev.network !== req.network ||
      eip155AddressToLower(prev.signerAddress) !== eip155AddressToLower(req.signerAddress)
    ) {
      throw new SigningPolicyError(
        'replace_mismatch',
        'Replacement tx must match replaced row network and signer',
      );
    }
    if (req.nonce !== prev.nonce) {
      throw new SigningPolicyError(
        'replace_nonce_mismatch',
        `Replacement nonce ${req.nonce.toString(10)} != previous ${prev.nonce.toString(10)}`,
      );
    }
    const minMaxFee = (prev.maxFeePerGas * 1125n + 999n) / 1000n;
    const minPriority = (prev.maxPriorityFeePerGas * 1125n + 999n) / 1000n;
    if (req.maxFeePerGas < minMaxFee || req.maxPriorityFeePerGas < minPriority) {
      throw new SigningPolicyError(
        'replace_bump_too_small',
        'Replacement fee bump must raise both maxFeePerGas and maxPriorityFeePerGas by >= 12.5%',
      );
    }
  }

  let decodedCall: ReturnType<typeof decodeFunctionData<typeof ZKPAY_DEPOSIT_FACTORY_ABI>>;
  try {
    decodedCall = decodeFunctionData({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      data: req.data,
    });
  } catch {
    throw new SigningPolicyError('disallowed_selector', 'Calldata is not a valid factory sweep call');
  }

  if (decodedCall.functionName !== 'sweep' && decodedCall.functionName !== 'sweepMany') {
    throw new SigningPolicyError(
      'disallowed_selector',
      `Factory function "${decodedCall.functionName}" is not on the sweep allow-list`,
    );
  }

  const allowedPairs = new Set<string>();
  for (const idText of req.paymentIds) {
    let parsed: ReturnType<typeof decodeId>;
    try {
      parsed = decodeId(idText);
    } catch {
      throw new SigningPolicyError('invalid_payment_id', 'EVM sweep paymentId failed strict decodeId');
    }
    if (parsed.fields.family !== FAMILY_CODES.eip155 || parsed.fields.scheme !== 1) {
      throw new SigningPolicyError(
        'payment_id_family_mismatch',
        `Expected eip155/1 paymentId, got family 0x${parsed.fields.family.toString(16)} scheme ${String(parsed.fields.scheme)}`,
      );
    }
    const idNetwork = toCaip2('eip155', parsed.fields.networkRef);
    if (idNetwork !== req.network) {
      throw new SigningPolicyError(
        'payment_id_network_mismatch',
        `EVM paymentId network (${idNetwork ?? 'unknown'}) does not match ${req.network}`,
      );
    }
    const idAnchorLower = `0x${Buffer.from(parsed.fields.anchor).toString('hex')}`;
    if (idAnchorLower !== pinnedFactoryLower) {
      throw new SigningPolicyError(
        'payment_id_anchor_mismatch',
        `EVM paymentId anchor ${idAnchorLower} does not match pinned factory ${pinnedFactoryLower}`,
      );
    }
    const idDigest = `0x${Buffer.from(computeDigest(parsed.payload)).toString('hex')}`;
    const destLower = `0x${Buffer.from(parsed.fields.destination).toString('hex')}`;
    allowedPairs.add(`${destLower}:${idDigest}`);
  }

  if (decodedCall.functionName === 'sweep') {
    const [dest, digestHex] = decodedCall.args;
    const key = `${eip155AddressToLower(dest)}:${digestHex.toLowerCase()}`;
    if (!allowedPairs.has(key)) {
      throw new SigningPolicyError(
        'payment_id_mismatch',
        'sweep(destination, digest) does not match any provided payment ID',
      );
    }
  } else {
    const [items] = decodedCall.args;
    if (items.length === 0) {
      throw new SigningPolicyError('empty_batch', 'sweepMany items cannot be empty');
    }
    for (const item of items) {
      const key = `${eip155AddressToLower(item.destination)}:${item.digest.toLowerCase()}`;
      if (!allowedPairs.has(key)) {
        throw new SigningPolicyError(
          'payment_id_mismatch',
          'sweepMany item does not match any provided payment ID',
        );
      }
    }
  }

  return { maxGasCostWei: req.gas * req.maxFeePerGas };
}

export const eip155SigningDriver: SigningFamilyDriver<
  UnsignedEip155SweepTxRequest,
  SignedEip155Tx
> = {
  family: 'eip155',
  keyEnv: {
    curve: 'secp256k1',
    kmsEnvVar: 'KMS_EVM_KEY_NAME',
    localEnvVar: 'LOCAL_EVM_PRIVATE_KEY',
    localKeyId: 'local-eip155',
  },

  async getAddress(ctx): Promise<Address> {
    return ctx.backend.getSecp256k1Address(ctx.keyId);
  },

  async signSweep(ctx, request): Promise<SignedEip155Tx> {
    const signerAddress = await ctx.backend.getSecp256k1Address(ctx.keyId);
    const { maxGasCostWei } = validateEip155SweepTx(
      { ...request, signerAddress },
      ctx.registry,
    );

    ctx.reserveGasCap(request.network, maxGasCostWei);

    const tx: TransactionSerializableEIP1559 = {
      type: 'eip1559',
      chainId: request.chainId,
      nonce: Number(request.nonce),
      to: request.to,
      value: request.value,
      data: request.data,
      gas: request.gas,
      maxFeePerGas: request.maxFeePerGas,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas,
    };

    const unsignedHex = serializeTransaction(tx);
    const signingDigestHex = keccak256(unsignedHex);
    const signingDigest32 = Uint8Array.from(Buffer.from(signingDigestHex.slice(2), 'hex'));

    const sig = await ctx.backend.signSecp256k1Digest(ctx.keyId, signingDigest32);
    const rawTxHex = serializeTransaction(tx, {
      r: `0x${Buffer.from(sig.r).toString('hex')}`,
      s: `0x${Buffer.from(sig.s).toString('hex')}`,
      yParity: sig.recovery,
    });
    const txHash = keccak256(rawTxHex);

    return { rawTxHex, txHash, signerAddress, unsignedHex };
  },
};

export async function signEip155PlainTransfer(
  ctx: {
    readonly backend: Parameters<typeof eip155SigningDriver.signSweep>[0]['backend'];
    readonly keyId: string;
    readonly reserveGasCap: (network: string, estimatedFee: bigint) => void;
  },
  request: Eip155EvacuateTxRequest,
): Promise<SignedEip155Tx> {
  if (request.value <= 0n) {
    throw new SigningPolicyError('evacuate_zero_value', 'Evacuate transfer value must be positive');
  }
  if (request.maxFeePerGas > request.maxFeePerGasCapWei) {
    throw new SigningPolicyError(
      'fee_cap_exceeded',
      `maxFeePerGas ${request.maxFeePerGas.toString(10)} exceeds cap ${request.maxFeePerGasCapWei.toString(10)}`,
    );
  }
  const signerAddress = await ctx.backend.getSecp256k1Address(ctx.keyId);
  ctx.reserveGasCap(request.network, request.gas * request.maxFeePerGas);

  const tx: TransactionSerializableEIP1559 = {
    type: 'eip1559',
    chainId: request.chainId,
    nonce: Number(request.nonce),
    to: request.to,
    value: request.value,
    data: '0x',
    gas: request.gas,
    maxFeePerGas: request.maxFeePerGas,
    maxPriorityFeePerGas: request.maxPriorityFeePerGas,
  };

  const unsignedHex = serializeTransaction(tx);
  const signingDigestHex = keccak256(unsignedHex);
  const signingDigest32 = Uint8Array.from(Buffer.from(signingDigestHex.slice(2), 'hex'));
  const sig = await ctx.backend.signSecp256k1Digest(ctx.keyId, signingDigest32);
  const rawTxHex = serializeTransaction(tx, {
    r: `0x${Buffer.from(sig.r).toString('hex')}`,
    s: `0x${Buffer.from(sig.s).toString('hex')}`,
    yParity: sig.recovery,
  });
  const txHash = keccak256(rawTxHex);
  return { rawTxHex, txHash, signerAddress, unsignedHex };
}
