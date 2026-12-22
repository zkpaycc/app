import {
  FAMILY_CODES,
  decodeId,
  digest as computeDigest,
  toCaip2,
} from '@zkpay/core';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  deriveSolanaDepositPda,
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
 * Validates Solana sweep / deposit-ATA-prefund instructions against the `SWP-03` allow-list:
 * - Only `solana/1` program instructions (`sweep_native` tag `0` or `sweep_token` tag `1`),
 *   `ComputeBudget` instructions, or `CreateIdempotent` (byte `1`) on Associated Token Program
 *   for a deposit ATA `@app/signing` derives itself from `paymentIds` + pinned registry.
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

  const allowedDepositAtas = new Set<string>();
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
    const idDigest = computeDigest(parsed.payload);
    const depositPda = deriveSolanaDepositPda(
      programBytes,
      parsed.fields.destination,
      idDigest,
    ).addressBytes;
    if (parsed.terms.asset !== undefined && parsed.terms.asset.length === 33) {
      const tokenProgFlag = parsed.terms.asset[0];
      const mintBytes = parsed.terms.asset.subarray(1);
      const tokenProgram =
        tokenProgFlag === 1
          ? 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
          : 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
      const ata = deriveSolanaAta(depositPda, parseSolanaAddress(tokenProgram), mintBytes);
      allowedDepositAtas.add(ata.address);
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
    if (ix.programId === ASSOCIATED_TOKEN_PROGRAM_ID) {
      if (ix.data.length !== 1 || ix.data[0] !== 1) {
        throw new SigningPolicyError(
          'disallowed_ata_ix',
          'Associated Token Program instruction must be CreateIdempotent (byte 1)',
        );
      }
      const targetAta = ix.accountAddresses[1];
      if (targetAta === undefined || !allowedDepositAtas.has(targetAta)) {
        throw new SigningPolicyError(
          'ata_not_derived_deposit',
          `ATA target ${targetAta ?? 'missing'} is not a derived deposit ATA for paymentIds`,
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
