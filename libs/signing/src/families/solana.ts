import {
  FAMILY_CODES,
  decodeId,
  toCaip2,
} from '@zkpay/core';
import {
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import type { RegistryClient } from '@zkpay/registry';
import type { Ed25519SignatureResult } from '../kms.js';
import { SigningPolicyError } from '../policy-error.js';
import type { SigningFamilyDriver } from './contract.js';

export const SOLANA_COMPUTE_BUDGET_PROGRAM_ID =
  'ComputeBudget111111111111111111111111111111';

export interface SolanaInstructionSummary {
  readonly programId: string;
  readonly data: Uint8Array;
  readonly accountAddresses: readonly string[];
}

export interface SolanaSweepAllowlistRequest {
  readonly network: string;
  readonly instructions: readonly SolanaInstructionSummary[];
  readonly paymentIds: readonly string[];
  readonly estimatedFeeLamports: bigint;
}

export type SolanaSweepSignRequest = SolanaSweepAllowlistRequest & {
  readonly serializedMessage: Uint8Array;
};

/**
 * Validates Solana sweep instructions against the `SWP-03` allow-list: only `solana/1` program
 * instructions (`sweep_native` tag `0` or `sweep_token` tag `1`) and `ComputeBudget` instructions.
 */
export function validateSolanaSweepInstructions(
  req: SolanaSweepAllowlistRequest,
  registry: RegistryClient,
): void {
  const deployment = registry.getSchemeDeployment(req.network, 'solana/1');
  if (deployment === undefined) {
    throw new SigningPolicyError(
      'unknown_deployment',
      `No solana/1 deployment in pinned registry for ${req.network}`,
    );
  }
  const programId = deployment.anchor;
  const programBytes = parseSolanaAddress(programId);

  for (const idText of req.paymentIds) {
    let parsed: ReturnType<typeof decodeId>;
    try {
      parsed = decodeId(idText);
    } catch {
      throw new SigningPolicyError('invalid_payment_id', 'Solana sweep paymentId failed strict decodeId');
    }
    if (parsed.fields.family !== FAMILY_CODES.solana || parsed.fields.scheme !== 1) {
      throw new SigningPolicyError(
        'payment_id_family_mismatch',
        `Expected solana/1 paymentId, got family 0x${parsed.fields.family.toString(16)} scheme ${String(parsed.fields.scheme)}`,
      );
    }
    const idNetwork = toCaip2('solana', parsed.fields.networkRef);
    if (idNetwork !== req.network) {
      throw new SigningPolicyError(
        'payment_id_network_mismatch',
        `Solana paymentId network (${idNetwork ?? 'unknown'}) does not match ${req.network}`,
      );
    }
    if (
      parsed.fields.anchor.length !== programBytes.length ||
      !parsed.fields.anchor.every((b, idx) => b === programBytes[idx])
    ) {
      throw new SigningPolicyError(
        'payment_id_anchor_mismatch',
        'Solana paymentId anchor does not match pinned solana/1 program ID',
      );
    }
  }

  if (req.instructions.length === 0) {
    throw new SigningPolicyError('empty_instructions', 'Solana transaction has no instructions');
  }

  for (const ix of req.instructions) {
    if (ix.programId === SOLANA_COMPUTE_BUDGET_PROGRAM_ID) {
      continue;
    }
    if (ix.programId === programId) {
      const tag = ix.data[0];
      if (tag !== 0 && tag !== 1) {
        throw new SigningPolicyError(
          'disallowed_solana_ix',
          `Solana program instruction tag ${String(tag)} is not sweep_native (0) or sweep_token (1)`,
        );
      }
      continue;
    }
    throw new SigningPolicyError(
      'disallowed_solana_program',
      `Solana instruction targets disallowed program ${ix.programId}`,
    );
  }
}

export const solanaSigningDriver: SigningFamilyDriver<
  SolanaSweepSignRequest,
  Ed25519SignatureResult
> = {
  family: 'solana',
  keyEnv: {
    curve: 'ed25519',
    kmsEnvVar: 'KMS_SOLANA_KEY_NAME',
    localEnvVar: 'LOCAL_SOLANA_KEYPAIR_JSON',
    localKeyId: 'local-solana',
  },

  async getAddress(ctx): Promise<string> {
    const pubKey = await ctx.backend.getEd25519PublicKey(ctx.keyId);
    return formatSolanaAddress(pubKey);
  },

  async signSweep(ctx, request): Promise<Ed25519SignatureResult> {
    validateSolanaSweepInstructions(request, ctx.registry);
    ctx.reserveGasCap(request.network, request.estimatedFeeLamports);
    return ctx.backend.signEd25519Message(ctx.keyId, request.serializedMessage);
  },
};
