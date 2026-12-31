import {
  findPayment,
  storeNewPayment,
  storeOrReuseChannel,
  type OwnerScope,
  type PaymentEntity,
} from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { digest as digestOf } from '@zkpay/core';
import { assertOwnMode, unavailable, unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { PaymentRequest } from '../schemas/create-payment.js';
import { findAdapter } from './checks/contract.js';
import { assertSameDeposit } from './checks/deposit.js';
import { checkNewPayment, type IdToCheck } from './checks/index.js';
import type { IdempotencyKey } from './idempotency-key.js';
import { mintPaymentId, resolveMintTerms } from './mint.js';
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
const MERCHANT_CREATES_PER_MINUTE = 600;
const ANONYMOUS_CREATES_PER_10_SECONDS = 10;

export async function createPayment(
  request: PaymentRequest,
  registrant: Registrant,
  key: IdempotencyKey,
  runtime: ApiRuntimeService,
): Promise<CreatedPayment> {
  if (registrant.scope !== null) {
    await assertAccountMayCreate(request, registrant.scope, runtime);
  } else {
    await limitAnonymousCreate(registrant.ipHash, runtime);
  }
  if (request.reuseChannel === true) return getOrCreateChannel(request, registrant, key, runtime);

  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const created = await findOrCreate(request, registrant, key, runtime);
    if (created !== null) return created;
  }
  throw unavailable(new Error('Other requests were faster every time'));
}

async function getOrCreateChannel(
  request: PaymentRequest,
  registrant: Registrant,
  key: IdempotencyKey,
  runtime: ApiRuntimeService,
): Promise<CreatedPayment> {
  const { scope } = registrant;
  if (scope === null) {
    throw unprocessable(
      API_ERROR_CODES.invalidRequest,
      'reuse_channel requires an API key or dashboard session.',
      'reuse_channel',
    );
  }
  if (!('terms' in request.source)) {
    throw unprocessable(
      API_ERROR_CODES.invalidRequest,
      'reuse_channel cannot be used with id; send network, asset and reference_id.',
      'reuse_channel',
    );
  }
  const effectiveKind =
    request.kind ?? (request.source.terms.amount === undefined ? 'per_customer' : 'single');
  if (effectiveKind !== 'per_customer') {
    throw unprocessable(
      API_ERROR_CODES.invalidRequest,
      'reuse_channel requires kind "per_customer".',
      'reuse_channel',
    );
  }
  const referenceId = request.referenceId;
  if (referenceId === undefined || referenceId.trim() === '') {
    throw unprocessable(
      API_ERROR_CODES.invalidRequest,
      'reuse_channel requires reference_id.',
      'reference_id',
    );
  }

  const { network, asset, destination } = await resolveMintTerms(
    request.source.terms,
    scope,
    runtime,
  );
  assertOwnMode(scope, !network.testnet);

  const id = await mintPaymentId(request.source.terms, scope, runtime);
  const decoded = decodeNewId(id);
  const adapter = findAdapter(decoded, runtime);
  const checked = await checkNewPayment({ decoded, adapter }, request, registrant, runtime);

  await claimForChannel(key, id);
  const stored = await runtime.dataSource.transaction((manager) =>
    storeOrReuseChannel(
      manager,
      scope,
      {
        livemode: !network.testnet,
        network: network.caip2,
        asset: asset.id,
        referenceId,
        destination,
      },
      checked.payment,
      request.webhookUrl,
    ),
  );
  return {
    payment: stored.payment,
    outcome: stored.outcome,
    warnings:
      stored.outcome === 'found'
        ? warnOfIgnoredFields(stored.payment, request, {
            scope,
            isReplay: false,
            storedWebhookUrl: stored.existingWebhookUrl,
          })
        : [...checked.warnings, ...warningsAbout(stored.payment, request, scope)],
  };
}

/** Refuses a key that another request used. The id behind it doesn't matter, because the customer names the channel. */
async function claimForChannel(key: IdempotencyKey, id: string): Promise<void> {
  if (!(await key.claim(id))) await key.read();
}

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
  request: PaymentRequest,
  { merchantId }: OwnerScope,
  runtime: ApiRuntimeService,
): Promise<void> {
  await runtime.enforceRateLimit({
    key: `rl:pay:create:m:${merchantId}`,
    limit: MERCHANT_CREATES_PER_MINUTE,
    windowSeconds: 60,
  });
  if ('terms' in request.source && request.source.terms.destination !== undefined) {
    throw new ApiDomainError(
      409,
      API_ERROR_CODES.destinationManagedByAccount,
      'destination cannot be set when authenticated. Your account uses its active destination from the dashboard.',
      { param: 'destination' },
    );
  }
}

async function limitAnonymousCreate(ipHash: Buffer, runtime: ApiRuntimeService): Promise<void> {
  await runtime.enforceRateLimit({
    key: `rl:pay:create:ip:${ipHash.toString('hex')}`,
    limit: ANONYMOUS_CREATES_PER_10_SECONDS,
    windowSeconds: 10,
  });
}

async function idFor(
  { source }: PaymentRequest,
  scope: OwnerScope | null,
  runtime: ApiRuntimeService,
): Promise<string> {
  return 'id' in source ? source.id : mintPaymentId(source.terms, scope, runtime);
}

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
