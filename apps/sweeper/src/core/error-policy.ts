import { AllProvidersFailedError } from '@app/chain';
import { isDatabaseOutage } from '@app/db';
import { SigningPolicyError } from '@app/signing';

export class InsufficientFundsError extends Error {
  override readonly name = 'InsufficientFundsError';

  constructor(readonly wallet: string, message = `The wallet ${wallet} cannot pay for the next sweep`) {
    super(message);
  }
}

export function cannotPay(wallet: string): InsufficientFundsError {
  return new InsufficientFundsError(wallet);
}

/**
 * Policy refusal codes tied to one payment's data or cost estimation rather than a structural
 * bug/compromise in the caller. Quarantine only the offending balance while paging ops loudly.
 */
const QUARANTINABLE_POLICY_CODES = new Set([
  'payment_id_mismatch',
  'invalid_payment_id',
  'payment_id_network_mismatch',
  'payment_id_anchor_mismatch',
  'solana_cost_understated',
  'empty_batch',
  'empty_instructions',
  'empty_sui_transaction',
  'unknown_deployment',
]);

export function isQuarantinablePolicyError(error: unknown): error is SigningPolicyError {
  return error instanceof SigningPolicyError && QUARANTINABLE_POLICY_CODES.has(error.code);
}

/**
 * Systemic errors affect the whole network or operator wallet (RPC outage, Postgres outage,
 * empty wallet, daily gas cap, gas above max cap, or structural signing allow-list refusals).
 * They must NEVER be blamed on an individual payment.
 */
export function isSystemicError(error: unknown): boolean {
  if (error instanceof InsufficientFundsError) return true;
  if (error instanceof AllProvidersFailedError) return true;
  if (isDatabaseOutage(error)) return true;
  if (error instanceof SigningPolicyError) return !QUARANTINABLE_POLICY_CODES.has(error.code);
  return false;
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Lightweight FIFO async mutex for serializing short critical sections per network. */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
