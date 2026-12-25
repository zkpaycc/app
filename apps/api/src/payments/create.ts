import { findPayment, storeNewPayment, type OwnerScope, type PaymentEntity } from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { digest as digestOf } from '@zkpay/core';
import { assertOwnMode, unavailable, unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { PaymentRequest } from '../schemas/create-payment.js';
import { findAdapter } from './checks/contract.js';
import { assertSameDeposit } from './checks/deposit.js';
import { checkNewPayment, type IdToCheck } from './checks/index.js';
import type { IdempotencyKey } from './idempotency-key.js';
import { mintPaymentId } from './mint.js';
import { decodeNewId } from './payment-id.js';
import type { Registrant } from './registrant.js';
import { warnOfIgnoredFields, warningsAbout, type PaymentWarning } from './warnings.js';

export interface CreatedPayment {
  readonly payment: PaymentEntity;
  readonly outcome: 'created' | 'found' | 'replayed';
  readonly warnings: readonly PaymentWarning[];
}

/** Another request can win twice: once the key, and then the row of the payment it stands for. */
const ATTEMPTS = 3;

export async function createPayment(
  request: PaymentRequest,
  registrant: Registrant,
  key: IdempotencyKey,
  runtime: ApiRuntimeService,
): Promise<CreatedPayment> {
  if (registrant.scope !== null) await assertAccountMayCreate(request, registrant.scope, runtime);

  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const created = await findOrCreate(request, registrant, key, runtime);
    if (created !== null) return created;
  }
  throw unavailable(new Error('Other requests were faster every time'));
}

/** `null` when another request got in between, so its payment can be found now. */
async function findOrCreate(
  request: PaymentRequest,
  registrant: Registrant,
  key: IdempotencyKey,
  runtime: ApiRuntimeService,
): Promise<CreatedPayment | null> {
  const { scope } = registrant;
  const remembered = await key.read();
  const id = remembered ?? (await idFor(request, scope, runtime));
  const decoded = decodeNewId(id);
  const adapter = findAdapter(decoded, runtime);
  const digest = Buffer.from(digestOf(decoded.payload));

  const existing = await findPayment(runtime.dataSource.manager, digest);
  if (existing !== null) {
    assertSamePayment(existing, request, scope, adapter);
    if (!(await key.claim(id))) return null;
    const isReplay = remembered !== null;
    return {
      payment: existing,
      outcome: isReplay ? 'replayed' : 'found',
      warnings: [
        ...warningsAbout(existing, request, scope),
        ...warnOfIgnoredFields(existing, request, { scope, isReplay }),
      ],
    };
  }

  const checked = await checkNewPayment({ decoded, adapter }, request, registrant, runtime);
  if (!(await key.claim(id))) return null;
  const payment = await storeNewPayment(runtime.dataSource, checked.payment, request.webhookUrl);
  if (payment === null) return null;
  return {
    payment,
    outcome: 'created',
    warnings: [...checked.warnings, ...warningsAbout(payment, request, scope)],
  };
}

async function assertAccountMayCreate(
  { webhookUrl }: PaymentRequest,
  { merchantId }: OwnerScope,
  runtime: ApiRuntimeService,
): Promise<void> {
  await runtime.enforceRateLimit({
    key: `rl:pay:create:m:${merchantId}`,
    limit: 600,
    windowSeconds: 60,
  });
  if (webhookUrl === undefined) return;
  throw unprocessable(
    API_ERROR_CODES.webhookUrlRequiresEndpoint,
    'webhook_url is for requests without a token. Your account has webhook endpoints instead: add one with POST /v2/webhook-endpoints.',
    'webhook_url',
  );
}

async function idFor(
  { source }: PaymentRequest,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<string> {
  return 'id' in source ? source.id : mintPaymentId(source.terms, scope, runtime);
}

/** A payment that nobody or another account registered first is never handed over. */
function assertSamePayment(
  existing: PaymentEntity,
  { source }: PaymentRequest,
  scope: OwnerScope | null,
  adapter: IdToCheck['adapter'],
): void {
  if (scope !== null) {
    assertOwnMode(scope, existing.livemode);
    if (existing.merchantId !== scope.merchantId) {
      throw new ApiDomainError(
        409,
        API_ERROR_CODES.paymentAlreadyRegistered,
        'This payment id was registered before, and not by your account.',
      );
    }
  }
  assertSameDeposit(source, existing.depositBytes, adapter);
}
