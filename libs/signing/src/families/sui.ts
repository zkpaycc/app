import { messageWithIntent, toSerializedSignature } from '@mysten/sui/cryptography';
import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { normalizeSuiAddress } from '@zkpay/family-sui';
import type { RegistryClient } from '@zkpay/registry';
import type { Secp256k1SignatureResult } from '../kms.js';
import { SigningPolicyError } from '../policy-error.js';
import type { SigningFamilyDriver } from './contract.js';

export interface SuiMoveCallSummary {
  readonly packageId: string;
  readonly module: string;
  readonly functionName: string;
}

export interface SuiSweepSignRequest {
  readonly network: string;
  readonly calls: readonly SuiMoveCallSummary[];
  readonly txBytes?: Uint8Array;
  readonly intentDigest32?: Uint8Array;
  readonly estimatedGasMist: bigint;
}

export interface SignedSuiTx extends Secp256k1SignatureResult {
  readonly serializedSignature: string;
  readonly suiAddress: string;
}

const ALLOWED_SUI_FUNCTIONS = new Set(['sweep_coins', 'sweep_balance']);

export function computeSuiSecp256k1Digest(txBytes: Uint8Array): Uint8Array {
  const intentMessage = messageWithIntent('TransactionData', txBytes);
  return sha256(blake2b(intentMessage, { dkLen: 32 }));
}

export function formatSuiSecp256k1SerializedSignature(sig: Secp256k1SignatureResult): string {
  const compact = new Uint8Array(64);
  compact.set(sig.r, 0);
  compact.set(sig.s, 32);
  return toSerializedSignature({
    signatureScheme: 'Secp256k1',
    signature: compact,
    publicKey: new Secp256k1PublicKey(sig.compressedPublicKey),
  });
}

export function validateSuiSweepCalls(
  network: string,
  calls: readonly SuiMoveCallSummary[],
  registry: RegistryClient,
): void {
  const deployment = registry.getSchemeDeployment(network, 'sui/1');
  if (deployment === undefined) {
    throw new SigningPolicyError(
      'unknown_deployment',
      `No sui/1 deployment in pinned registry for ${network}`,
    );
  }
  const rawPkg = deployment['packageId'];
  if (typeof rawPkg !== 'string' || rawPkg.length === 0) {
    throw new SigningPolicyError(
      'missing_sui_package_id',
      `sui/1 deployment for ${network} is missing required packageId (anchor is Registry object ID, not Move package ID)`,
    );
  }
  let pinnedPkg: string;
  try {
    pinnedPkg = normalizeSuiAddress(rawPkg).toLowerCase();
  } catch {
    throw new SigningPolicyError(
      'invalid_sui_package_id',
      `Invalid sui/1 packageId "${rawPkg}" in pinned registry for ${network}`,
    );
  }
  if (calls.length === 0) {
    throw new SigningPolicyError('empty_ptb', 'Sui PTB has no Move calls');
  }
  for (const call of calls) {
    let normCallPkg: string;
    try {
      normCallPkg = normalizeSuiAddress(call.packageId).toLowerCase();
    } catch {
      throw new SigningPolicyError(
        'disallowed_sui_package',
        `Invalid Sui MoveCall packageId "${call.packageId}"`,
      );
    }
    if (normCallPkg !== pinnedPkg) {
      throw new SigningPolicyError(
        'disallowed_sui_package',
        `Sui MoveCall package ${normCallPkg} does not match pinned ${pinnedPkg}`,
      );
    }
    if (call.module !== 'deposit' || !ALLOWED_SUI_FUNCTIONS.has(call.functionName)) {
      throw new SigningPolicyError(
        'disallowed_sui_function',
        `Sui MoveCall ${call.module}::${call.functionName} is not on the sweep allow-list`,
      );
    }
  }
}

export const suiSigningDriver: SigningFamilyDriver<SuiSweepSignRequest, SignedSuiTx> = {
  family: 'sui',
  keyEnv: {
    curve: 'secp256k1',
    kmsEnvVar: 'KMS_SUI_KEY_NAME',
    localEnvVar: 'LOCAL_SUI_PRIVATE_KEY',
    localKeyId: 'local-sui',
  },

  async getAddress(ctx): Promise<string> {
    const compressed = await ctx.backend.getSecp256k1PublicKey(ctx.keyId);
    return new Secp256k1PublicKey(compressed).toSuiAddress();
  },

  async signSweep(ctx, request): Promise<SignedSuiTx> {
    validateSuiSweepCalls(request.network, request.calls, ctx.registry);
    let digest32: Uint8Array;
    if (request.txBytes !== undefined) {
      digest32 = computeSuiSecp256k1Digest(request.txBytes);
      if (
        request.intentDigest32 !== undefined &&
        (request.intentDigest32.length !== 32 ||
          !request.intentDigest32.every((b, idx) => b === digest32[idx]))
      ) {
        throw new SigningPolicyError(
          'sui_digest_mismatch',
          'Provided Sui intentDigest32 does not match txBytes intent digest',
        );
      }
    } else if (request.intentDigest32 !== undefined) {
      if (request.intentDigest32.length !== 32) {
        throw new SigningPolicyError(
          'invalid_sui_digest',
          'Sui intentDigest32 must be exactly 32 bytes',
        );
      }
      digest32 = request.intentDigest32;
    } else {
      throw new SigningPolicyError(
        'missing_sui_payload',
        'Sui sweep signing requires txBytes or intentDigest32',
      );
    }
    ctx.reserveGasCap(request.network, request.estimatedGasMist);
    const sig = await ctx.backend.signSecp256k1Digest(ctx.keyId, digest32);
    return {
      ...sig,
      serializedSignature: formatSuiSecp256k1SerializedSignature(sig),
      suiAddress: new Secp256k1PublicKey(sig.compressedPublicKey).toSuiAddress(),
    };
  },
};
