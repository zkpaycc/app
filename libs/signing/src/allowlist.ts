import { keccak_256 } from '@noble/hashes/sha3.js';
import { decodeId, digest as computeDigest } from '@zkpay/core';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/family-evm/sweep';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  deriveSolanaDepositPda,
  eip155AddressToLower,
  parseSolanaAddress,
} from './helpers.js';
import type { RegistryClient } from '@zkpay/registry';
import { decodeFunctionData, type Address, type Hex } from 'viem';

const TEXT_ENCODER = new TextEncoder();

export const WEBHOOK_EVENT_ID_RE = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
export const WEBHOOK_BODY_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
export const WEBHOOK_SIGN_CLOCK_SKEW_SECONDS = 60;

export const WEBHOOK_DOMAIN = Object.freeze({
  name: 'zkpay-webhook',
  version: '1',
} as const);

export const WEBHOOK_TYPES = Object.freeze({
  Webhook: [
    { name: 'id', type: 'string' },
    { name: 'timestamp', type: 'uint64' },
    { name: 'bodyHash', type: 'bytes32' },
  ],
} as const);

const DOMAIN_TYPEHASH = keccak_256(
  TEXT_ENCODER.encode('EIP712Domain(string name,string version)'),
);

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeUint256Be(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export const WEBHOOK_DOMAIN_SEPARATOR: Uint8Array = keccak_256(
  concatBytes(
    DOMAIN_TYPEHASH,
    keccak_256(TEXT_ENCODER.encode(WEBHOOK_DOMAIN.name)),
    keccak_256(TEXT_ENCODER.encode(WEBHOOK_DOMAIN.version)),
  ),
);

export const WEBHOOK_TYPEHASH: Uint8Array = keccak_256(
  TEXT_ENCODER.encode('Webhook(string id,uint64 timestamp,bytes32 bodyHash)'),
);

export class SigningPolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`Signing policy refused (${code}): ${message}`);
    this.name = 'SigningPolicyError';
    this.code = code;
  }
}

export interface WebhookSignFields {
  readonly id: string;
  readonly timestamp: bigint;
  readonly bodyHash: Hex;
}

/**
 * Validates the 3 webhook fields and computes the domain-separated EIP-712 digest internally.
 * `@app/signing` NEVER accepts a raw 32-byte digest on the webhook path (`05-backend/webhooks.md`).
 */
export function computeValidatedWebhookDigest(
  fields: WebhookSignFields,
  nowSeconds = Math.floor(Date.now() / 1000),
): Uint8Array {
  if (!WEBHOOK_EVENT_ID_RE.test(fields.id)) {
    throw new SigningPolicyError('invalid_event_id', `Event id "${fields.id}" is malformed`);
  }
  if (!WEBHOOK_BODY_HASH_RE.test(fields.bodyHash)) {
    throw new SigningPolicyError('invalid_body_hash', 'bodyHash must be 0x + 64 hex chars');
  }
  const skew = Math.abs(Number(fields.timestamp) - nowSeconds);
  if (!Number.isFinite(skew) || skew > WEBHOOK_SIGN_CLOCK_SKEW_SECONDS) {
    throw new SigningPolicyError(
      'webhook_timestamp_skew',
      `Webhook timestamp ${fields.timestamp.toString(10)} is more than ${String(WEBHOOK_SIGN_CLOCK_SKEW_SECONDS)}s from clock`,
    );
  }

  const idHash = keccak_256(TEXT_ENCODER.encode(fields.id));
  const bodyHashBytes = Uint8Array.from(Buffer.from(fields.bodyHash.slice(2), 'hex'));
  const structHash = keccak_256(
    concatBytes(WEBHOOK_TYPEHASH, idHash, encodeUint256Be(fields.timestamp), bodyHashBytes),
  );
  return keccak_256(
    concatBytes(new Uint8Array([0x19, 0x01]), WEBHOOK_DOMAIN_SEPARATOR, structHash),
  );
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
  if (eip155AddressToLower(req.to) !== eip155AddressToLower(deployment.anchor)) {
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

  // Re-derive allowed `(destination, digest)` pairs from `paymentIds`
  const allowedPairs = new Set<string>();
  for (const idText of req.paymentIds) {
    const parsed = decodeId(idText);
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
    const parsed = decodeId(idText);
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
      const ata = deriveSolanaAta(depositPda, mintBytes, parseSolanaAddress(tokenProgram));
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
      // CreateIdempotent discriminator = 1; account[1] is the ATA being created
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

export interface SuiMoveCallSummary {
  readonly packageId: string;
  readonly module: string;
  readonly functionName: string;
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

/**
 * Validates an emergency evacuate native transfer (`SWP-03`, operator key leak playbook).
 * Refused whenever `evacuateTo` is unset.
 */
export function validateEvacuateRequest(input: {
  readonly to: string;
  readonly data: Uint8Array;
  readonly evacuateTo: string | undefined;
}): void {
  if (input.evacuateTo === undefined || input.evacuateTo.trim().length === 0) {
    throw new SigningPolicyError(
      'evacuate_disabled',
      'SIGNER_EVACUATE_TO is unset; evacuate transfers are refused',
    );
  }
  if (input.to.toLowerCase() !== input.evacuateTo.trim().toLowerCase()) {
    throw new SigningPolicyError(
      'evacuate_target_mismatch',
      'Evacuate destination does not match configured SIGNER_EVACUATE_TO',
    );
  }
  if (input.data.length !== 0) {
    throw new SigningPolicyError(
      'evacuate_nonempty_data',
      'Evacuate transfer must carry empty calldata',
    );
  }
}

/**
 * Tracks UTC-day operator gas-fee spend per `(network, keyId)` against `dailyGasFeeCap` (`SWP-03`, `D-167`).
 * Bounds gas/rent burn if a software bug loops reverted sweeps.
 */
export class DailyGasCapTracker {
  private readonly spendByDayKey = new Map<string, bigint>();
  private readonly nowFn: () => Date;

  constructor(nowFn: () => Date = () => new Date()) {
    this.nowFn = nowFn;
  }

  private bucketKey(network: string, keyId: string): string {
    const day = this.nowFn().toISOString().slice(0, 10);
    return `${day}\0${network}\0${keyId}`;
  }

  getSpentToday(network: string, keyId: string): bigint {
    return this.spendByDayKey.get(this.bucketKey(network, keyId)) ?? 0n;
  }

  checkAndReserve(network: string, keyId: string, estimatedFee: bigint, dailyCap: bigint): void {
    if (estimatedFee < 0n) {
      throw new SigningPolicyError('negative_fee', 'Estimated fee cannot be negative');
    }
    const key = this.bucketKey(network, keyId);
    const current = this.spendByDayKey.get(key) ?? 0n;
    if (current + estimatedFee > dailyCap) {
      throw new SigningPolicyError(
        'daily_gas_cap_exceeded',
        `Daily gas fee cap exceeded for ${network}/${keyId}: spent=${current.toString(10)} + est=${estimatedFee.toString(10)} > cap=${dailyCap.toString(10)}`,
      );
    }
    this.spendByDayKey.set(key, current + estimatedFee);
  }
}
