import { viewPayments, type PaymentEntity, type ViewedPayment } from '@app/db';
import type { PayerPaymentProjection } from '@app/domain';
import type { PaymentOwnerBlockDto } from '../openapi/payments.dto.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export type ShownPayment = PayerPaymentProjection & {
  readonly checkout_url: string;
  readonly cancel_url: string | null;
  readonly return_on: 'detected' | 'confirmed';
  readonly auto_redirect_seconds: number;
  readonly owner?: PaymentOwnerBlockDto;
};

interface Audience {
  readonly isOwner: boolean;
}

export async function showPayments(
  payments: readonly PaymentEntity[],
  audience: Audience,
  runtime: ApiRuntimeService,
): Promise<ShownPayment[]> {
  const viewed = await viewPayments(runtime.dataSource.manager, payments);
  return viewed.map((payment) => showView(payment, audience, runtime));
}

export function showView(
  { payment, view }: ViewedPayment,
  { isOwner }: Audience,
  { config }: ApiRuntimeService,
): ShownPayment {
  return {
    ...view,
    checkout_url: `${config.PAY_ORIGIN}/p/${view.id}`,
    cancel_url: payment.cancelUrl,
    return_on: payment.returnOn,
    auto_redirect_seconds: payment.autoRedirectSeconds,
    ...(isOwner ? { owner: ownerBlockOf(payment, view.id) } : {}),
  };
}

export async function showPayment(
  payment: PaymentEntity,
  audience: Audience,
  runtime: ApiRuntimeService,
): Promise<ShownPayment> {
  const [shown] = await showPayments([payment], audience, runtime);
  if (shown === undefined) throw new Error('A payment has no view');
  return shown;
}

function ownerBlockOf(payment: PaymentEntity, id: string): PaymentOwnerBlockDto {
  return {
    reference_id: payment.referenceId,
    registered_via: payment.registeredVia,
    resolution: payment.resolution,
    deliveries_url: `/v2/events?payment=${id}`,
  };
}
