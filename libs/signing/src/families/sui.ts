import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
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
  readonly intentDigest32: Uint8Array;
  readonly estimatedGasMist: bigint;
}

const ALLOWED_SUI_FUNCTIONS = new Set(['sweep_coins', 'sweep_balance']);

/**
 * Validates every Move call in a Sui PTB targets the pinned `sui/1` published Move package's
 * sweep functions (`SWP-03`). Uses `deployment.packageId` (distinct from `deployment.anchor`,
 * which per `SPEC.md` `F-sui-2` is the shared Registry object ID).
 */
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

export const suiSigningDriver: SigningFamilyDriver<
  SuiSweepSignRequest,
  Secp256k1SignatureResult
> = {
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

  async signSweep(ctx, request): Promise<Secp256k1SignatureResult> {
    validateSuiSweepCalls(request.network, request.calls, ctx.registry);
    ctx.reserveGasCap(request.network, request.estimatedGasMist);
    return ctx.backend.signSecp256k1Digest(ctx.keyId, request.intentDigest32);
  },
};
