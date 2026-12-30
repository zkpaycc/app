import type { OwnerScope, PaymentEntity } from '@app/db';
import { canonicalizeJcs } from '@app/domain';
import type { PaymentRequest } from '../schemas/create-payment.js';

export const PAYMENT_WARNING_CODES = [
  'below_sweep_threshold',
  'fields_ignored',
  'reference_id_not_stored',
  'solana_unfunded_destination',
] as const;

export interface PaymentWarning {
  readonly code: string;
  readonly message: string;
}

export function warningsAbout(
  { amount, sweepThreshold }: PaymentEntity,
  { referenceId }: PaymentRequest,
  scope: OwnerScope | null,
): PaymentWarning[] {
  const warnings: PaymentWarning[] = [];
  if (amount !== null && BigInt(amount) < BigInt(sweepThreshold)) {
    warnings.push({
      code: 'below_sweep_threshold',
      message: `amount ${amount} is below ${sweepThreshold}, the least that is forwarded automatically. Amounts are in the asset's smallest unit. A payment this small waits at its address until more arrives or you forward it yourself.`,
    });
  }
  if (scope === null && referenceId !== undefined) {
    warnings.push({
      code: 'reference_id_not_stored',
      message:
        'reference_id is kept only for payments that belong to an account, so send an API key. Or use metadata, which the payer can see.',
    });
  }
  return warnings;
}

/** Anybody may get these, so they must not tell what only the owner of the payment may see. */
export function warnOfIgnoredFields(
  payment: PaymentEntity,
  request: PaymentRequest,
  {
    scope,
    isReplay,
    storedWebhookUrl,
  }: {
    readonly scope: OwnerScope | null;
    readonly isReplay: boolean;
    readonly storedWebhookUrl?: string | null | undefined;
  },
): PaymentWarning[] {
  const webhookIgnored =
    request.webhookUrl === undefined || isReplay
      ? false
      : storedWebhookUrl === undefined
        ? true
        : request.webhookUrl !== storedWebhookUrl;
  const ignored = [
    ...(differs(request.kind, payment.kind) ? ['kind'] : []),
    ...(differs(request.metadata, payment.metadata) ? ['metadata'] : []),
    ...(scope !== null && differs(request.referenceId, payment.referenceId) ? ['reference_id'] : []),
    ...(differs(request.redirectUrl, payment.redirectUrl) ? ['redirect_url'] : []),
    ...(differs(request.cancelUrl, payment.cancelUrl) ? ['cancel_url'] : []),
    ...(differs(request.returnOn, payment.returnOn) ? ['return_on'] : []),
    ...(differs(request.autoRedirectSeconds, payment.autoRedirectSeconds)
      ? ['auto_redirect_seconds']
      : []),
    ...(webhookIgnored ? ['webhook_url'] : []),
  ];
  if (ignored.length === 0) return [];
  return [
    {
      code: 'fields_ignored',
      message: `This payment exists already and stays as it is, so these fields had no effect: ${ignored.join(', ')}.`,
    },
  ];
}

function differs(asked: unknown, stored: unknown): boolean {
  return asked !== undefined && canonicalizeJcs(asked) !== canonicalizeJcs(stored);
}
