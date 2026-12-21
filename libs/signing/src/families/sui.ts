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
 * Validates every Move call in a Sui PTB targets the pinned `sui/1` package's sweep functions (`SWP-03`).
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
  const pinnedPkg = deployment.anchor.toLowerCase();
  if (calls.length === 0) {
    throw new SigningPolicyError('empty_ptb', 'Sui PTB has no Move calls');
  }
  for (const call of calls) {
    if (call.packageId.toLowerCase() !== pinnedPkg) {
      throw new SigningPolicyError(
        'disallowed_sui_package',
        `Sui MoveCall package ${call.packageId} does not match pinned ${deployment.anchor}`,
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

  async signSweep(ctx, request): Promise<Secp256k1SignatureResult> {
    validateSuiSweepCalls(request.network, request.calls, ctx.registry);
    ctx.reserveGasCap(request.network, request.estimatedGasMist);
    return ctx.backend.signSecp256k1Digest(ctx.keyId, request.intentDigest32);
  },
};
