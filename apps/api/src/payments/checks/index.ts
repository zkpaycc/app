import {
  getOwnerMerchant,
  paymentColumnsOf,
  readSweepThreshold,
  type NewPayment,
  type OwnerScope,
} from '@app/db';
import { createLogger } from '@app/domain';
import type { AnyFamilyAdapter, DecodedId } from '@zkpay/core';
import { assertOwnMode } from '../../common/refusals.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { PaymentRequest } from '../../schemas/create-payment.js';
import { assertWebhookUrlReachable } from '../../webhooks/webhook-url.js';
import { blameFor } from '../blame.js';
import type { Registrant } from '../registrant.js';
import type { PaymentWarning } from '../warnings.js';
import { findContract, verifyAnchor } from './contract.js';
import { assertSameDeposit } from './deposit.js';
import { assertOwnerSignedFor, checkDestination } from './destination.js';
import {
  assertKindFits,
  assertQuoteOpen,
  assertTermsKnown,
  requireListedAsset,
} from './terms.js';

const logger = createLogger('api');

export interface IdToCheck {
  readonly decoded: DecodedId;
  readonly adapter: AnyFamilyAdapter;
}

interface CheckedPayment {
  readonly payment: NewPayment;
  readonly warnings: readonly PaymentWarning[];
}

/** In the documented order: an id that breaks several rules is refused for the first of them. */
export async function checkNewPayment(
  { decoded, adapter }: IdToCheck,
  request: PaymentRequest,
  { scope, via, ipHash }: Registrant,
  runtime: ApiRuntimeService,
): Promise<CheckedPayment> {
  const { source, webhookUrl } = request;
  const blame = blameFor(source);

  const contract = findContract(decoded, adapter, blame, runtime);
  const { network } = contract;
  if (scope !== null) assertOwnMode(scope, !network.testnet);
  const anchor = await verifyAnchor(decoded, adapter, contract, blame, runtime);

  assertTermsKnown(decoded);
  const asset = requireListedAsset(decoded, network, blame, runtime);
  assertQuoteOpen(decoded, blame);
  assertKindFits(request.kind, decoded);

  const warnings = await checkDestination(decoded, adapter, network, blame, runtime);
  if (scope !== null) await assertOwnerSignedFor(decoded, adapter, scope, blame, runtime);

  const deposit = await adapter.deriveDeposit(decoded, anchor);
  assertSameDeposit(source, deposit.raw, adapter);
  if (webhookUrl !== undefined) {
    await assertWebhookUrlReachable(webhookUrl, 'webhook_url', runtime);
  }

  const [sweepThreshold, toleranceBps] = await Promise.all([
    readSweepThreshold(runtime.redis, asset, logger),
    readTolerance(scope, runtime),
  ]);
  const columns = paymentColumnsOf({ id: decoded, network, asset, adapter, deposit });
  const payment: NewPayment = {
    ...columns,
    kind: request.kind ?? columns.kind,
    merchantId: scope?.merchantId ?? null,
    registeredVia: via,
    registrantIpHash: ipHash,
    toleranceBps,
    sweepThreshold: (sweepThreshold ?? 0n).toString(),
    metadata: { ...request.metadata },
    referenceId: scope === null ? null : (request.referenceId ?? null),
    redirectUrl: request.redirectUrl ?? null,
  };
  return { payment, warnings };
}

async function readTolerance(
  scope: OwnerScope | null,
  { dataSource }: ApiRuntimeService,
): Promise<number> {
  if (scope === null) return 0;
  const { toleranceBps } = await getOwnerMerchant(dataSource.manager, scope);
  return toleranceBps;
}
