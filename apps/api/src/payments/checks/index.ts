import {
  getOwnerMerchant,
  paymentColumnsOf,
  readSweepThreshold,
  type MerchantEntity,
  type NewPayment,
  type OwnerScope,
  type ReturnOnMode,
} from '@app/db';
import { createLogger } from '@app/domain';
import type { AnyFamilyAdapter, DecodedId } from '@zkpay/core';
import type { Asset } from '@zkpay/registry';
import { assertOwnMode } from '../../common/refusals.js';
import { invalidRequest } from '../../common/input.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { PaymentRequest } from '../../schemas/create-payment.js';
import { isLinkToWebsite } from '../../schemas/return-link.js';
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

const DEFAULT_AUTO_REDIRECT_SECONDS = 5;

/** The order is documented: an id that breaks several rules is refused for the first of them. */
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
  if (scope !== null) await assertOwnerSignedFor(decoded, network, scope, blame, runtime);

  const deposit = await adapter.deriveDeposit(decoded, anchor);
  assertSameDeposit(source, deposit.raw, adapter);
  if (webhookUrl !== undefined) {
    await assertWebhookUrlReachable(webhookUrl, 'webhook_url', runtime);
  }

  const [sweepThreshold, merchant] = await Promise.all([
    readSweepThreshold(runtime.redis, asset, logger),
    readMerchant(scope, runtime),
  ]);
  const columns = paymentColumnsOf({ id: decoded, network, asset, adapter, deposit });
  const effectiveKind = request.kind ?? columns.kind;
  const redirectUrl = request.redirectUrl ?? merchant?.defaultRedirectUrl ?? null;
  const cancelUrl = request.cancelUrl ?? merchant?.defaultCancelUrl ?? null;
  assertReturnLinkAllowed(redirectUrl, 'redirect_url', network.testnet);
  assertReturnLinkAllowed(cancelUrl, 'cancel_url', network.testnet);
  const returnOn = resolveReturnOn(request.returnOn, effectiveKind, asset, decoded, merchant);
  const autoRedirectSeconds =
    request.autoRedirectSeconds ?? merchant?.autoRedirectSeconds ?? DEFAULT_AUTO_REDIRECT_SECONDS;

  const payment: NewPayment = {
    ...columns,
    kind: effectiveKind,
    merchantId: scope?.merchantId ?? null,
    registeredVia: via,
    registrantIpHash: ipHash,
    toleranceBps: merchant?.toleranceBps ?? 0,
    sweepThreshold: (sweepThreshold ?? 0n).toString(),
    metadata: { ...request.metadata },
    referenceId: scope === null ? null : (request.referenceId ?? null),
    redirectUrl,
    cancelUrl,
    returnOn,
    autoRedirectSeconds,
  };
  return { payment, warnings };
}

function assertReturnLinkAllowed(
  url: string | null,
  field: 'redirect_url' | 'cancel_url',
  isTestnet: boolean,
): void {
  if (url === null) return;
  if (isLinkToWebsite(url, { allowLocalhost: isTestnet })) return;
  throw invalidRequest(
    isTestnet
      ? 'must be an https link to a website (or http://localhost on testnets), without a login or IP address.'
      : 'must be an https link to a website, without a login, an IP address or localhost.',
    field,
  );
}

function resolveReturnOn(
  requested: ReturnOnMode | undefined,
  kind: string,
  asset: Asset,
  decoded: DecodedId,
  merchant: MerchantEntity | null,
): ReturnOnMode {
  if (requested !== undefined) return requested;
  if (kind === 'per_customer') return 'confirmed';
  if (merchant === null) return 'confirmed';
  if (merchant.fastReturnMode === 'always') return 'detected';
  if (merchant.fastReturnMode === 'off') return 'confirmed';
  const isUsdStablecoin = asset.symbol === 'USDC' || asset.symbol === 'USDT';
  if (!isUsdStablecoin || decoded.terms.amount === undefined) return 'confirmed';
  const maxAtomic = BigInt(merchant.fastReturnMaxUsdCents) * 10n ** BigInt(asset.decimals);
  return decoded.terms.amount * 100n <= maxAtomic ? 'detected' : 'confirmed';
}

async function readMerchant(
  scope: OwnerScope | null,
  { dataSource }: ApiRuntimeService,
): Promise<MerchantEntity | null> {
  if (scope === null) return null;
  return getOwnerMerchant(dataSource.manager, scope);
}
