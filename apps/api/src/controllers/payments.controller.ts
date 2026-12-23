import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { getChainFamily } from '@app/chain';
import {
  MerchantEntity,
  OrderEntity,
  PaymentEntity,
  TransferEntity,
  applyTransition,
  buildPayerProjectionFromEntities,
  getCachedAssetPolicy,
  getCachedPayerProjection,
  getOwnerPaymentByDigest,
  getPrefundStatus,
  invalidateCachedPayerProjection,
  listOwnerForwards,
  listOwnerPayments,
  setCachedPayerProjection,
  setPrefundStatus,
  touchCheckoutActivity,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  MAX_RFC3339_EPOCH_SECONDS,
  canonicalTxHashForNetwork,
  canonicalWatchAddressForFamily,
  extractRawTermsBytes,
  formatPaymentRefWithHyphen,
  formatUtcSeconds,
  getFamilySpec,
  validateDestination,
  type PayerPaymentProjection,
} from '@app/domain';
import { SsrfHttpError, validateAndResolveWebhookUrl } from '@app/http';
import {
  AddressError,
  IdError,
  UnsupportedAnchorError,
  UnsupportedFamilyError,
  UnsupportedSchemeError,
  decodeId,
  digest as computeDigest,
  encodeId,
  familyNameByCode,
  paymentRef,
  toCaip10,
  toCaip19,
  type DecodedId,
  type VerifiedAnchor,
} from '@zkpay/core';
import type { Response } from 'express';
import { Owner, Public, Scopes, requireOwnerScope, tryGetOwnerScope } from '../auth/decorators.js';
import { bestEffort } from '../common/best-effort.js';
import type { ZkpayRequest } from '../common/http.types.js';
import {
  ForwardListResponseDto,
  PaymentListResponseDto,
  PaymentResponseDto,
  RegisterPaymentRequestDto,
  ResolutionRequestDto,
} from '../openapi/dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const SCHEME_SLUG_RE = /^([a-z0-9-]+)\/([0-9]+)$/;
const VALID_KINDS = new Set(['single', 'reusable', 'per_customer']);
const VALID_RESOLUTIONS = new Set(['marked_paid', 'refunded', 'ignored']);
const CLOSED_SCHEME_STATUSES = new Set(['issuance-closed', 'recovery-only']);
const SDK_UPGRADE_GUIDANCE = 'Update @zkpay/sdk to the latest version.';
const POLICY_STALE_MS = 24 * 60 * 60 * 1000;

function findActiveReplacementScheme(
  deployments: readonly {
    readonly caip2: string;
    readonly scheme: string;
    readonly status: string;
  }[],
  caip2: string,
  family: string,
  excludeScheme: string,
): string | undefined {
  let best: { readonly scheme: string; readonly version: number } | undefined;
  for (const dep of deployments) {
    if (dep.caip2 !== caip2 || dep.status !== 'active' || dep.scheme === excludeScheme) {
      continue;
    }
    const match = SCHEME_SLUG_RE.exec(dep.scheme);
    if (match?.[1] !== family || match[2] === undefined) {
      continue;
    }
    const version = Number.parseInt(match[2], 10);
    if (best === undefined || version > best.version) {
      best = { scheme: dep.scheme, version };
    }
  }
  return best?.scheme;
}

function isPgUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; driverError?: { code?: unknown } };
  return (e.code ?? e.driverError?.code) === '23505';
}

function parsePaymentIdToDigest(id: string): Buffer {
  try {
    const decoded = decodeId(id);
    return Buffer.from(computeDigest(decoded.payload));
  } catch {
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidKey,
      'Payment identifier must be a canonical bech32m payment ID (zkpay1...).',
      { param: 'id' },
    );
  }
}

function csvEscape(value: string | null | undefined): string {
  const s = value ?? '';
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

type PaymentWithOptionalOwner = PayerPaymentProjection & {
  readonly owner?: {
    readonly merchant_reference: string | null;
    readonly registered_via: string;
    readonly resolution: string | null;
    readonly refund_tx_hash: string | null;
    readonly order_customer: Record<string, unknown> | null;
    readonly deliveries_url: string;
  };
};

@ApiTags('Payments & Forwards')
@Controller('v2')
export class PaymentsController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  private async touchCheckout(digestHex: string): Promise<void> {
    await bestEffort('touch_checkout_activity', () =>
      touchCheckoutActivity(this.runtime.redis, digestHex),
    );
  }

  private async cachePayerProjection(
    digestHex: string,
    stateVersion: number,
    projection: PayerPaymentProjection,
  ): Promise<void> {
    await bestEffort('cache_payer_projection', () =>
      setCachedPayerProjection(this.runtime.redis, digestHex, stateVersion, projection),
    );
  }

  /**
   * Batched projection hydrator (zero N+1): loads all unified `transfers` (incoming + confirmed
   * sweeps) in 1 query and (when `includeOwner`) all referenced `orders` customers in 1 query.
   */
  private async hydratePayments(
    payments: readonly PaymentEntity[],
    includeOwner: boolean,
  ): Promise<PaymentWithOptionalOwner[]> {
    if (payments.length === 0) return [];
    const mgr = this.runtime.dataSource.manager;
    const digests = payments.map((p) => p.digest);

    const allTransfers = await mgr
      .getRepository(TransferEntity)
      .createQueryBuilder('t')
      .where('t.digest = ANY(:digests)', { digests })
      .getMany();

    const transfersByDigest = new Map<string, TransferEntity[]>();
    for (const t of allTransfers) {
      if (t.digest === null) continue;
      const hex = t.digest.toString('hex');
      const list = transfersByDigest.get(hex);
      if (list !== undefined) list.push(t);
      else transfersByDigest.set(hex, [t]);
    }

    const orderCustomerByHandle = new Map<string, Record<string, unknown> | null>();
    if (includeOwner) {
      const handles = [
        ...new Set(
          payments
            .map((p) => p.orderHandle)
            .filter((h): h is string => h !== null && h.length > 0),
        ),
      ];
      if (handles.length > 0) {
        const orders = await mgr
          .getRepository(OrderEntity)
          .createQueryBuilder('o')
          .select(['o.handle', 'o.customer'])
          .where('o.handle = ANY(:handles)', { handles })
          .getMany();
        for (const o of orders) {
          orderCustomerByHandle.set(o.handle, o.customer);
        }
      }
    }

    return payments.map((payment) => {
      const hex = payment.digest.toString('hex');
      const projection = buildPayerProjectionFromEntities(
        payment,
        transfersByDigest.get(hex) ?? [],
        payment.orderHandle,
      );
      if (!includeOwner) {
        return projection;
      }
      return {
        ...projection,
        owner: {
          merchant_reference: payment.merchantReference,
          registered_via: payment.registeredVia,
          resolution: payment.resolution,
          refund_tx_hash: payment.refundTxHash,
          order_customer:
            payment.orderHandle !== null
              ? (orderCustomerByHandle.get(payment.orderHandle) ?? null)
              : null,
          deliveries_url: `/v2/events?payment=${encodeId(payment.idBytes)}`,
        },
      };
    });
  }

  private async resolveEffectiveSweepThreshold(network: string, assetId: string): Promise<bigint> {
    const regAsset = this.runtime.registry.client.getAsset(assetId);
    const regThreshold =
      regAsset !== undefined && /^[0-9]+$/.test(regAsset.sweepThreshold)
        ? BigInt(regAsset.sweepThreshold)
        : 0n;
    const policy = await getCachedAssetPolicy(this.runtime.redis, network, assetId);
    if (
      policy !== null &&
      Date.now() - new Date(policy.computedAt).getTime() <= POLICY_STALE_MS &&
      /^[0-9]+$/.test(policy.sweepThreshold) &&
      BigInt(policy.sweepThreshold) > regThreshold
    ) {
      return BigInt(policy.sweepThreshold);
    }
    return regThreshold;
  }

  /**
   * `POST /v2/payments` — All 11 checks in exact spec order (`API-05`, `D-173`, `D-175`).
   */
  @Public()
  @Scopes('payments:write')
  @Post('payments')
  @ApiOperation({ summary: 'Register a locally-minted v2 payment ID for monitoring and sweeping' })
  @ApiBody({ type: RegisterPaymentRequestDto })
  @ApiResponse({ status: 201, type: PaymentResponseDto })
  @ApiResponse({ status: 200, type: PaymentResponseDto })
  async registerPayment(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: Record<string, unknown>,
  ) {
    const isAuthenticated = req.auth.kind !== 'anonymous';
    const ownerScope = tryGetOwnerScope(req);

    if (ownerScope !== null) {
      await this.runtime.enforceRateLimit({
        key: `rl:pay:create:m:${ownerScope.merchantId}`,
        limit: 600,
        windowSeconds: 60,
      });
    } else {
      await this.runtime.enforceRateLimit({
        key: `rl:pay:create:ip:${req.clientIpHash.toString('hex')}`,
        limit: 30,
        windowSeconds: 60,
      });
    }

    // Check 1: Body schema
    if (typeof body['id'] !== 'string' || body['id'].length === 0 || body['id'].length > 832) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Field "id" is required and must be at most 832 characters.',
        { param: 'id' },
      );
    }
    const idInput = body['id'];

    let metadata: Record<string, string> = {};
    if (body['metadata'] !== undefined) {
      if (
        typeof body['metadata'] !== 'object' ||
        body['metadata'] === null ||
        Array.isArray(body['metadata'])
      ) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'metadata must be a flat JSON object with string values.',
          { param: 'metadata' },
        );
      }
      const entries = Object.entries(body['metadata'] as Record<string, unknown>);
      if (entries.length > 50) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'metadata may have at most 50 keys.',
          { param: 'metadata' },
        );
      }
      const cleanMeta: Record<string, string> = {};
      for (const [k, v] of entries) {
        if (typeof v !== 'string') {
          throw new ApiDomainError(
            400,
            API_ERROR_CODES.invalidRequest,
            `metadata["${k}"] must be a string value.`,
            { param: 'metadata' },
          );
        }
        cleanMeta[k] = v;
      }
      if (Buffer.byteLength(JSON.stringify(cleanMeta), 'utf8') > 4_096) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'Serialized metadata must be at most 4,096 UTF-8 bytes.',
          { param: 'metadata' },
        );
      }
      metadata = cleanMeta;
    }

    let merchantReference: string | null = null;
    if (body['merchant_reference'] !== undefined && body['merchant_reference'] !== null) {
      if (
        typeof body['merchant_reference'] !== 'string' ||
        body['merchant_reference'].length > 128
      ) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'merchant_reference must be a string of at most 128 characters.',
          { param: 'merchant_reference' },
        );
      }
      merchantReference = body['merchant_reference'];
    }

    let redirectUrl: string | null = null;
    if (body['redirect_url'] !== undefined && body['redirect_url'] !== null) {
      if (typeof body['redirect_url'] !== 'string' || body['redirect_url'].length > 2_048) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'redirect_url must be a valid https URL of at most 2,048 characters.',
          { param: 'redirect_url' },
        );
      }
      let parsedRedirect: URL;
      try {
        parsedRedirect = new URL(body['redirect_url']);
      } catch {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'redirect_url must be a valid https URL.',
          { param: 'redirect_url' },
        );
      }
      if (parsedRedirect.protocol !== 'https:') {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'redirect_url must use the https scheme.',
          { param: 'redirect_url' },
        );
      }
      redirectUrl = body['redirect_url'];
    }

    let inlineWebhookUrl: string | null = null;
    if (body['webhook_url'] !== undefined && body['webhook_url'] !== null) {
      if (isAuthenticated) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.webhookUrlRequiresEndpoint,
          'Authenticated accounts must register webhook endpoints instead of passing inline webhook_url.',
          { param: 'webhook_url' },
        );
      }
      if (typeof body['webhook_url'] !== 'string') {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'webhook_url must be a string.',
          { param: 'webhook_url' },
        );
      }
      inlineWebhookUrl = body['webhook_url'].trim();
    }

    // Check 2: Strict canonical decodeId
    let decoded: DecodedId;
    try {
      decoded = decodeId(idInput);
    } catch (err) {
      if (err instanceof IdError) {
        throw new ApiDomainError(400, API_ERROR_CODES.invalidId, err.message, {
          param: 'id',
          details: { reason: err.code },
        });
      }
      throw new ApiDomainError(400, API_ERROR_CODES.invalidId, 'Invalid payment ID.', {
        param: 'id',
      });
    }

    const { fields } = decoded;

    // Check 3: Family & scheme routing
    const adapter = this.runtime.registry.adapterSet.getByCode(fields.family);
    const family = adapter?.family ?? familyNameByCode(fields.family);
    if (adapter === undefined || family === undefined) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unsupportedFamily,
        `Unsupported payment ID family code ${String(fields.family)}.`,
        { param: 'id' },
      );
    }
    if (!adapter.schemes.includes(fields.scheme)) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unsupportedScheme,
        `Unsupported scheme ${family}/${String(fields.scheme)}.`,
        { param: 'id' },
      );
    }

    // Check 4: Registry lookup + ENABLED_NETWORKS + active scheme + D-175 API key live/test mode
    const regNetwork = this.runtime.registry.client.getNetworkByRef(family, fields.networkRef);
    const schemeName = `${family}/${String(fields.scheme)}`;
    if (regNetwork === undefined) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.networkNotActive,
        'Payment ID network is not in the active registry.',
        { param: 'id' },
      );
    }
    if (!this.runtime.registry.isNetworkEnabled(regNetwork.caip2)) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.networkNotActive,
        `Network "${regNetwork.caip2}" is not enabled on this server.`,
        { param: 'id' },
      );
    }
    if (this.runtime.config.issuanceClosedNetworks.includes(regNetwork.caip2)) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.networkNotActive,
        `Network "${regNetwork.caip2}" is closed for new payments. Existing registered payments remain active and sweepable.`,
        {
          param: 'id',
          details: { network: regNetwork.caip2, reason: 'issuance_closed' },
        },
      );
    }
    const deployment = this.runtime.registry.client.getSchemeDeployment(
      regNetwork.caip2,
      schemeName,
    );
    if (deployment !== undefined && CLOSED_SCHEME_STATUSES.has(deployment.status)) {
      const replacementScheme = findActiveReplacementScheme(
        this.runtime.registry.client.getSnapshot().schemeDeployments,
        regNetwork.caip2,
        family,
        schemeName,
      );
      if (replacementScheme !== undefined) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.schemeIssuanceClosed,
          `Scheme "${schemeName}" on "${regNetwork.caip2}" is closed for new payments (superseded by "${replacementScheme}"). ${SDK_UPGRADE_GUIDANCE} Existing registered payments remain active and sweepable.`,
          {
            param: 'id',
            details: {
              scheme: schemeName,
              network: regNetwork.caip2,
              status: deployment.status,
              replacement_scheme: replacementScheme,
              action: 'upgrade_sdk',
              package: '@zkpay/sdk',
            },
          },
        );
      }
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.schemeIssuanceClosed,
        `Scheme "${schemeName}" on "${regNetwork.caip2}" is closed for new payments. Existing registered payments remain active and sweepable.`,
        {
          param: 'id',
          details: {
            scheme: schemeName,
            network: regNetwork.caip2,
            status: deployment.status,
          },
        },
      );
    }
    if (deployment === undefined || deployment.status !== 'active') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.networkNotActive,
        `Scheme "${schemeName}" is not active on "${regNetwork.caip2}".`,
        { param: 'id' },
      );
    }

    const livemode = !regNetwork.testnet;
    if (req.auth.kind === 'api_key') {
      const keyIsLive = !req.auth.testMode;
      if (keyIsLive !== livemode) {
        throw new ApiDomainError(
          403,
          API_ERROR_CODES.forbidden,
          `API key mode (${req.auth.testMode ? 'test' : 'live'}) does not match network "${regNetwork.caip2}" (${livemode ? 'live' : 'testnet'}).`,
          { details: { reason: 'key_mode_mismatch' } },
        );
      }
    }

    // Check 5: Anchor equality against registry + adapter.checkAnchor (with immutable success cache)
    const regAnchorBytes = adapter.parseAddress(deployment.anchor);
    if (
      regAnchorBytes.length !== fields.anchor.length ||
      !Buffer.from(regAnchorBytes).equals(Buffer.from(fields.anchor))
    ) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unsupportedAnchor,
        `Payment ID anchor does not match the active contract for "${schemeName}" on "${regNetwork.caip2}". ${SDK_UPGRADE_GUIDANCE}`,
        {
          param: 'id',
          details: {
            scheme: schemeName,
            network: regNetwork.caip2,
            expected_anchor: deployment.anchor,
            action: 'upgrade_sdk',
            package: '@zkpay/sdk',
          },
        },
      );
    }

    const reader = this.runtime.getReader(regNetwork.caip2);
    const anchorCacheKey = `${regNetwork.caip2}\0${schemeName}\0${Buffer.from(fields.anchor).toString('hex')}`;
    let verifiedAnchor: VerifiedAnchor | undefined =
      this.runtime.verifiedAnchorCache.get(anchorCacheKey);

    if (verifiedAnchor === undefined) {
      const check = await adapter.checkAnchor(
        decoded,
        reader !== undefined ? { reader } : undefined,
      );
      if (check.status === 'unsupported') {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.unsupportedAnchor,
          `Anchor verification failed (${check.reason}).`,
          { param: 'id', details: { reason: check.reason } },
        );
      }
      if (check.status === 'unchecked') {
        throw new ApiDomainError(
          503,
          API_ERROR_CODES.serviceUnavailable,
          'Unable to verify anchor against chain RPC; please retry.',
          { retryAfterSeconds: 5 },
        );
      }
      verifiedAnchor = check.anchor;
      this.runtime.verifiedAnchorCache.set(anchorCacheKey, verifiedAnchor);
    }

    // Check 6: Terms (must-understand unknown tags, registry asset, family asset-term match, quote_expiry)
    if (!decoded.payable || decoded.unknownTerms.some((t) => t.mustUnderstand)) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unknownTerm,
        'Payment ID contains an unknown must-understand term.',
        { param: 'id' },
      );
    }

    const familySpec = getFamilySpec(family);
    const suiRefMap = this.runtime.registry.client.getSuiNetworkRefMap();
    const caip19 =
      toCaip19(family, fields.networkRef, decoded.terms.asset, suiRefMap) ??
      (decoded.terms.asset === undefined
        ? this.runtime.registry.client
            .getSnapshot()
            .assets.find(
              (a) =>
                a.network === regNetwork.caip2 &&
                (a.standard === 'native' || a.contract === null),
            )?.id
        : undefined);
    const regAsset =
      caip19 !== undefined ? this.runtime.registry.client.getAsset(caip19) : undefined;
    if (
      regAsset === undefined ||
      regAsset.network !== regNetwork.caip2 ||
      (decoded.terms.asset !== undefined &&
        familySpec?.matchesRegistryAsset?.(decoded.terms.asset, regAsset) === false)
    ) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.assetNotSupported,
        'Asset is not in the official registry for this network (custom tokens run permissionlessly in protocol mode via @zkpay/sdk).',
        { param: 'id' },
      );
    }

    let quoteExpiryDate: Date | null = null;
    if (decoded.terms.quoteExpiry !== undefined) {
      if (decoded.terms.quoteExpiry * 1000n < BigInt(Date.now()) + 60_000n) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.quoteExpired,
          'quote_expiry must be at least 60 seconds in the future at registration.',
          { param: 'id' },
        );
      }
      if (decoded.terms.quoteExpiry > MAX_RFC3339_EPOCH_SECONDS) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.invalidRequest,
          'quote_expiry exceeds RFC 3339 maximum (9999-12-31T23:59:59Z).',
          { param: 'id', details: { reason: 'quote_expiry_out_of_range' } },
        );
      }
      quoteExpiryDate = new Date(Number(decoded.terms.quoteExpiry) * 1000);
    }

    // Check 7: Kind rules
    const hasAmount = decoded.terms.amount !== undefined;
    if (body['kind'] !== undefined && typeof body['kind'] !== 'string') {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Field "kind" must be a string when provided.',
        { param: 'kind' },
      );
    }
    const kind =
      typeof body['kind'] === 'string' && body['kind'].length > 0
        ? body['kind']
        : hasAmount
          ? 'single'
          : 'reusable';

    if (!VALID_KINDS.has(kind)) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.kindNotSupported,
        `Unsupported payment kind "${kind}".`,
        { param: 'kind' },
      );
    }
    const isNativeDisallowedForReusable =
      decoded.terms.asset === undefined &&
      familySpec?.capabilities.supportsReusableNative === false;
    if (kind === 'single' && !hasAmount) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.kindNotSupported,
        'Kind "single" requires an amount term in the payment ID.',
        { param: 'kind' },
      );
    }
    if ((kind === 'reusable' || kind === 'per_customer') && isNativeDisallowedForReusable) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.kindNotSupported,
        `Reusable and per_customer kinds are not supported for native ${family} coin.`,
        { param: 'kind' },
      );
    }

    // Check 8: Destination validation (shared API-04 library + D-111 check)
    const destDisplay = adapter.formatAddress(fields.destination, fields.networkRef);
    const destCaip10 =
      toCaip10(family, fields.networkRef, destDisplay, suiRefMap) ??
      `${regNetwork.caip2}:${destDisplay}`;

    const destResult = await validateDestination({
      network: regNetwork.caip2,
      destination: destCaip10,
      assets: [regAsset.id],
      registry: this.runtime.registry.client,
      reader,
    });
    if (destResult.readerFailed) {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Unable to verify destination against chain RPC; please retry.',
        { retryAfterSeconds: 5 },
      );
    }
    if (!destResult.valid) {
      const firstErr = destResult.errors[0];
      if (firstErr?.code === API_ERROR_CODES.destinationRejectsNative) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.destinationRejectsNative,
          firstErr.message,
          { param: 'id' },
        );
      }
      throw new ApiDomainError(
        422,
        firstErr?.code ?? API_ERROR_CODES.destinationInvalid,
        firstErr?.message ?? 'Destination validation failed.',
        {
          param: 'id',
          ...(firstErr?.reason !== undefined ? { details: { reason: firstErr.reason } } : {}),
        },
      );
    }

    // Check 9: Pinned destination check for authenticated callers (when enabled)
    if (ownerScope !== null && this.runtime.config.REQUIRE_PINNED_DESTINATION) {
      const pinned: Array<{ ok: number }> = await this.runtime.dataSource.query(
        `SELECT 1 AS ok FROM destinations WHERE merchant_id = $1 AND family = $2 AND destination = $3 AND status = 'active' LIMIT 1`,
        [ownerScope.merchantId, family, Buffer.from(fields.destination)],
      );
      if (pinned.length === 0) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.destinationNotPinned,
          'Destination is not an active pinned payout destination for this merchant account.',
          { param: 'id' },
        );
      }
    }

    // Check 10: Local deposit derivation & deposit_address byte comparison
    let derivedDeposit;
    try {
      derivedDeposit = await adapter.deriveDeposit(decoded, verifiedAnchor);
    } catch (err) {
      if (err instanceof UnsupportedAnchorError) {
        throw new ApiDomainError(422, API_ERROR_CODES.unsupportedAnchor, err.message, {
          param: 'id',
        });
      }
      if (err instanceof UnsupportedFamilyError) {
        throw new ApiDomainError(422, API_ERROR_CODES.unsupportedFamily, err.message, {
          param: 'id',
        });
      }
      if (err instanceof UnsupportedSchemeError) {
        throw new ApiDomainError(422, API_ERROR_CODES.unsupportedScheme, err.message, {
          param: 'id',
        });
      }
      throw err;
    }

    if (body['deposit_address'] !== undefined && body['deposit_address'] !== null) {
      if (typeof body['deposit_address'] !== 'string') {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'deposit_address must be a string.',
          { param: 'deposit_address' },
        );
      }
      let callerBytes: Uint8Array;
      try {
        callerBytes = adapter.parseAddress(body['deposit_address']);
      } catch (err) {
        if (err instanceof AddressError) {
          throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, err.message, {
            param: 'deposit_address',
          });
        }
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'Invalid deposit_address format.',
          { param: 'deposit_address' },
        );
      }
      if (!Buffer.from(callerBytes).equals(Buffer.from(derivedDeposit.raw))) {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.depositMismatch,
          'Caller deposit_address does not match server-derived deposit address.',
          { param: 'deposit_address' },
        );
      }
    }

    // Check 11: SSRF check for anonymous inline webhook_url (outside any DB transaction!)
    if (inlineWebhookUrl !== null) {
      try {
        await validateAndResolveWebhookUrl(inlineWebhookUrl, {
          allowHttpLocalhost: this.runtime.allowHttpWebhookLocalhost,
          nodeEnv: this.runtime.config.NODE_ENV,
        });
      } catch (err) {
        if (err instanceof SsrfHttpError) {
          throw new ApiDomainError(
            422,
            API_ERROR_CODES.webhookUrlNotAllowed,
            'Inline webhook_url failed SSRF validation.',
            { param: 'webhook_url' },
          );
        }
        throw err;
      }
    }

    const digestBytes = Buffer.from(computeDigest(decoded.payload));
    const digestHex = digestBytes.toString('hex');
    const rawRef = paymentRef(digestBytes).replace(/-/g, '');
    const sweepThreshold = await this.resolveEffectiveSweepThreshold(regNetwork.caip2, regAsset.id);
    const rawTermsBytes = Buffer.from(extractRawTermsBytes(decoded.payload));

    let toleranceBps = 0;
    if (ownerScope !== null) {
      const merchant = await this.runtime.dataSource
        .getRepository(MerchantEntity)
        .findOneBy({ id: ownerScope.merchantId });
      toleranceBps = merchant?.toleranceBps ?? 0;
    }

    const registeredVia =
      req.auth.kind === 'api_key'
        ? `api_key:${req.auth.prefix}`
        : req.auth.kind === 'session'
          ? `session:${req.auth.account}`
          : 'anonymous';

    const watchAddress = canonicalWatchAddressForFamily(family, derivedDeposit.address);

    let txOutcome: {
      readonly created: boolean;
      readonly payment: PaymentEntity;
      readonly includeOwner: boolean;
    };
    try {
      txOutcome = await this.runtime.dataSource.transaction(async (mgr) => {
        const payments = mgr.getRepository(PaymentEntity);
        const existing = await payments.findOneBy({ digest: digestBytes });

        if (existing !== null) {
          if (ownerScope === null) {
            return { created: false as const, payment: existing, includeOwner: false };
          }
          if (existing.merchantId === ownerScope.merchantId) {
            return { created: false as const, payment: existing, includeOwner: true };
          }
          throw new ApiDomainError(
            409,
            API_ERROR_CODES.paymentAlreadyRegistered,
            'This payment ID is already registered.',
          );
        }

        // Not save(): it would update a row another request inserted after the lookup above.
        await payments.insert({
          digest: digestBytes,
          idBytes: Buffer.from(decoded.payload),
          format: 2,
          family,
          scheme: fields.scheme,
          networkRef: Buffer.from(fields.networkRef),
          network: regNetwork.caip2,
          anchor: Buffer.from(fields.anchor),
          destination: Buffer.from(fields.destination),
          destinationCaip10: destCaip10,
          nonce: Buffer.from(fields.nonce),
          terms: rawTermsBytes,
          asset: regAsset.id,
          amount: decoded.terms.amount !== undefined ? decoded.terms.amount.toString(10) : null,
          quoteExpiry: quoteExpiryDate,
          depositBytes: Buffer.from(derivedDeposit.raw),
          depositAddress: derivedDeposit.address,
          watchAddress,
          orderHandle: null,
          orderPosition: null,
          ref: rawRef,
          kind,
          livemode,
          merchantId: ownerScope?.merchantId ?? null,
          registeredVia,
          registrantIpHash: req.clientIpHash,
          toleranceBps,
          sweepThreshold: sweepThreshold.toString(10),
          metadata,
          merchantReference: ownerScope !== null ? merchantReference : null,
          redirectUrl,
        });
        const inserted = await payments.findOneByOrFail({ digest: digestBytes });

        if (inlineWebhookUrl !== null) {
          await mgr.query(
            `
            INSERT INTO webhook_endpoints (merchant_id, payment_digest, url, envelope_version, status)
            VALUES (NULL, $1, $2, 2, 'active')
            ON CONFLICT DO NOTHING
            `,
            [digestBytes, inlineWebhookUrl],
          );
        }

        await mgr.query(`SELECT pg_notify('zkpay_payments', $1)`, [digestHex]);
        return { created: true as const, payment: inserted, includeOwner: ownerScope !== null };
      });
    } catch (err: unknown) {
      if (!isPgUniqueViolation(err)) {
        throw err;
      }
      const existing = await this.runtime.dataSource
        .getRepository(PaymentEntity)
        .findOneBy({ digest: digestBytes });
      if (existing === null) {
        throw err;
      }
      if (ownerScope === null) {
        txOutcome = { created: false, payment: existing, includeOwner: false };
      } else if (existing.merchantId === ownerScope.merchantId) {
        txOutcome = { created: false, payment: existing, includeOwner: true };
      } else {
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.paymentAlreadyRegistered,
          'This payment ID is already registered.',
        );
      }
    }

    const [payload] = await this.hydratePayments([txOutcome.payment], txOutcome.includeOwner);
    if (payload === undefined) {
      throw new ApiDomainError(500, API_ERROR_CODES.internalError, 'Failed to hydrate payment.');
    }

    // Warm public payer projection cache in Redis on initial creation
    if (txOutcome.created) {
      const publicProj: PayerPaymentProjection = { ...payload };
      delete (publicProj as { owner?: unknown }).owner;
      await this.cachePayerProjection(digestHex, txOutcome.payment.stateVersion, publicProj);
      res.status(201);
      return {
        ...payload,
        warnings: destResult.warnings.map((w) => ({ code: w.code, message: w.message })),
      };
    }

    res.status(200);
    return payload;
  }

  /**
   * `GET /v2/payments` — Owner-only keyset-paginated list (batched hydration, zero N+1!).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get('payments')
  @ApiOperation({ summary: 'List caller merchant payments (OwnerScope + D-175 mode isolated)' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'network', required: false })
  @ApiQuery({ name: 'asset', required: false })
  @ApiQuery({ name: 'kind', required: false })
  @ApiQuery({ name: 'livemode', required: false })
  @ApiQuery({ name: 'merchant_reference', required: false })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'created_from', required: false })
  @ApiQuery({ name: 'created_to', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, type: PaymentListResponseDto })
  async listPayments(
    @Req() req: ZkpayRequest,
    @Query('status') status?: string,
    @Query('network') network?: string,
    @Query('asset') asset?: string,
    @Query('kind') kind?: string,
    @Query('livemode') livemodeRaw?: string,
    @Query('merchant_reference') merchantReference?: string,
    @Query('q') query?: string,
    @Query('created_from') createdFrom?: string,
    @Query('created_to') createdTo?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const scope = requireOwnerScope(req);
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : 25;
    const livemode =
      livemodeRaw === 'true' ? true : livemodeRaw === 'false' ? false : undefined;
    const from =
      createdFrom !== undefined && !Number.isNaN(Date.parse(createdFrom))
        ? new Date(createdFrom)
        : undefined;
    const to =
      createdTo !== undefined && !Number.isNaN(Date.parse(createdTo))
        ? new Date(createdTo)
        : undefined;

    const { data, nextCursor } = await listOwnerPayments(
      this.runtime.dataSource.manager,
      scope,
      {
        ...(status !== undefined && status.length > 0 ? { status } : {}),
        ...(network !== undefined && network.length > 0 ? { network } : {}),
        ...(asset !== undefined && asset.length > 0 ? { asset } : {}),
        ...(kind !== undefined && kind.length > 0 ? { kind } : {}),
        ...(livemode !== undefined ? { livemode } : {}),
        ...(merchantReference !== undefined && merchantReference.length > 0
          ? { merchantReference }
          : {}),
        ...(query !== undefined && query.length > 0 ? { query } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        limit: Number.isFinite(limit) ? limit : 25,
        ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
      },
    );

    const hydrated = await this.hydratePayments(data, true);
    return { data: hydrated, next_cursor: nextCursor };
  }

  /**
   * `GET /v2/payments/:key` — High-throughput public payer projection (Redis cached + ETag/304 +
   * Redis TTL checkout activity, zero Postgres writes!) or private owner view.
   */
  @Public()
  @Scopes('payments:read')
  @Get('payments/:id')
  @ApiOperation({ summary: 'Read a payment by canonical payment ID (zkpay1...)' })
  @ApiResponse({ status: 200, type: PaymentResponseDto })
  @ApiResponse({ status: 304, description: 'Not Modified (ETag matches state_version)' })
  async getPayment(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ) {
    const digestBytes = parsePaymentIdToDigest(id);
    const digestHex = digestBytes.toString('hex');
    const ownerScope = tryGetOwnerScope(req);

    // Public anonymous fast path: Redis projection cache + weak ETag + 304 Not Modified (0 DB queries!)
    if (ownerScope === null) {
      const cached = await getCachedPayerProjection(this.runtime.redis, digestHex);
      if (cached !== null) {
        await this.touchCheckout(digestHex);
        const etag = `W/"${String(cached.stateVersion)}"`;
        res.setHeader('etag', etag);
        res.setHeader('cache-control', 'public, max-age=0, s-maxage=2');
        if (req.header('if-none-match') === etag) {
          res.status(304);
          return undefined;
        }
        return cached.projection;
      }
    }

    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: digestBytes });
    if (payment === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    let includeOwner = false;
    if (ownerScope !== null) {
      const owned = await getOwnerPaymentByDigest(
        this.runtime.dataSource.manager,
        ownerScope,
        digestBytes,
      );
      includeOwner = owned !== null;
    }

    // Touch checkout activity in Redis TTL (30m) — zero Postgres UPDATEs! (`D-40`)
    const [[hydrated]] = await Promise.all([
      this.hydratePayments([payment], includeOwner),
      this.touchCheckout(digestHex),
    ]);
    if (hydrated === undefined) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    if (!includeOwner) {
      await this.cachePayerProjection(digestHex, payment.stateVersion, hydrated);
      const etag = `W/"${String(payment.stateVersion)}"`;
      res.setHeader('etag', etag);
      res.setHeader('cache-control', 'public, max-age=0, s-maxage=2');
      if (req.header('if-none-match') === etag) {
        res.status(304);
        return undefined;
      }
    } else {
      res.setHeader('cache-control', 'private, no-store');
    }

    return hydrated;
  }

  /**
   * `POST /v2/payments/:key/resolution` — Manual exception resolution (`API-06`, `D-172` refund_tx_hash).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:write')
  @Post('payments/:id/resolution')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record or clear manual merchant resolution (with optional refund_tx_hash)' })
  @ApiBody({ type: ResolutionRequestDto })
  async setResolution(
    @Req() req: ZkpayRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const digestBytes = parsePaymentIdToDigest(id);
    const payment = await getOwnerPaymentByDigest(
      this.runtime.dataSource.manager,
      scope,
      digestBytes,
    );
    if (payment === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    const resVal = body['resolution'];
    if (resVal !== null && (typeof resVal !== 'string' || !VALID_RESOLUTIONS.has(resVal))) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'resolution must be "marked_paid", "refunded", "ignored", or null.',
        { param: 'resolution' },
      );
    }

    let refundTxHash: string | null = null;
    if (resVal === 'refunded' && body['refund_tx_hash'] !== undefined && body['refund_tx_hash'] !== null) {
      if (
        typeof body['refund_tx_hash'] !== 'string' ||
        body['refund_tx_hash'].trim().length === 0 ||
        body['refund_tx_hash'].length > 128
      ) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'refund_tx_hash must be a non-empty string up to 128 characters.',
          { param: 'refund_tx_hash' },
        );
      }
      refundTxHash = body['refund_tx_hash'].trim();
    }

    payment.resolution = resVal;
    payment.refundTxHash = resVal === 'refunded' ? refundTxHash : null;
    payment.updatedAt = new Date();
    const saved = await this.runtime.dataSource.getRepository(PaymentEntity).save(payment);
    const [hydrated] = await this.hydratePayments([saved], true);
    return hydrated;
  }

  /**
   * `POST /v2/payments/:key/prefund` — Request deposit ATA pre-funding via BullMQ 6 (`zkpay-prefunds`)
   * + Redis status tracking (`API-10`, `SWP-12`, `D-156`). Fails closed with `503` if Redis is down.
   */
  @Public()
  @Post('payments/:id/prefund')
  @ApiOperation({ summary: 'Request deposit pre-funding (e.g., Solana deposit ATA creation)' })
  async requestPrefund(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ) {
    const digestBytes = parsePaymentIdToDigest(id);
    const digestHex = digestBytes.toString('hex');

    await this.runtime.enforceRateLimit({
      key: `rl:prefund:ip:${req.clientIpHash.toString('hex')}`,
      limit: 5,
      windowSeconds: 3_600,
      failClosed: true,
    });

    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: digestBytes });
    if (payment === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    await this.touchCheckout(digestHex);

    if (payment.merchantId === null) {
      res.status(200);
      return { status: 'not_eligible', why: 'anonymous' };
    }
    if (payment.kind !== 'single' || payment.amount === null || payment.status !== 'waiting') {
      res.status(200);
      return { status: 'not_eligible', why: 'not_waiting' };
    }

    const prefundReason =
      getFamilySpec(payment.family)?.prefundReason?.({
        asset: payment.asset,
        network: payment.network,
        registry: this.runtime.registry.client,
      }) ?? null;
    if (prefundReason === null) {
      res.status(200);
      return { status: 'not_needed' };
    }

    const existing = await getPrefundStatus(this.runtime.redis, digestHex, prefundReason);
    if (existing !== null) {
      res.status(200);
      return {
        status: existing.status,
        reason: existing.reason,
        request_id: existing.requestId,
      };
    }

    const requestId = randomUUID();
    await setPrefundStatus(this.runtime.redis, digestHex, {
      status: 'queued',
      reason: prefundReason,
      requestId,
      updatedAt: new Date().toISOString(),
    });

    await this.runtime.getPrefundQueue().add(
      'prefund',
      {
        digestHex,
        network: payment.network,
        reason: prefundReason,
        merchantId: payment.merchantId,
      },
      {
        jobId: `prefund_${digestHex}_${prefundReason}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2_000 },
        removeOnComplete: { count: 1_000, age: 3_600 },
        removeOnFail: { count: 2_000, age: 86_400 },
      },
    );

    res.status(202);
    return {
      status: 'queued',
      reason: prefundReason,
      request_id: requestId,
    };
  }

  /**
   * `POST /v2/payments/:key/recover` — Wrong-network EVM payment recovery lookup (`MON-05`, `D-126`).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:write')
  @Post('payments/:id/recover')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record a wrong-network EVM transfer from chain receipt (never auto-forwards)' })
  async recoverWrongNetwork(
    @Req() req: ZkpayRequest,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const digestBytes = parsePaymentIdToDigest(id);
    const payment = await getOwnerPaymentByDigest(
      this.runtime.dataSource.manager,
      scope,
      digestBytes,
    );
    if (payment === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    await this.runtime.enforceRateLimit({
      key: `rl:recover:m:${scope.merchantId}`,
      limit: 30,
      windowSeconds: 3_600,
    });

    const network = typeof body['network'] === 'string' ? body['network'] : '';
    const txHash = typeof body['tx_hash'] === 'string' ? body['tx_hash'] : '';
    const regNet = this.runtime.registry.client.getNetwork(network);
    const chainFamily = getChainFamily(payment.family);
    if (
      regNet === undefined ||
      regNet.family !== payment.family ||
      chainFamily?.recoverWrongNetworkTransfer === undefined
    ) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.recoverNetworkInvalid,
        `Network "${network}" is not a valid ${payment.family} recovery network for this payment.`,
        { param: 'network' },
      );
    }

    const pool = this.runtime.getPool(network);
    if (pool === undefined) {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        `No RPC provider configured for "${network}".`,
        { retryAfterSeconds: 10 },
      );
    }

    const recoveredResult = await chainFamily.recoverWrongNetworkTransfer({
      network,
      txHash,
      depositAddress: payment.depositAddress,
      pool,
      registry: this.runtime.registry.client,
    });

    const normalizedTxHash = recoveredResult.txHash;
    const blockNum = recoveredResult.blockNumber;
    const blockHash = recoveredResult.blockHash;
    const blockTime = recoveredResult.blockTime;
    const matchedLogs = recoveredResult.transfers;
    let recorded = 0;

    await this.runtime.dataSource.transaction(async (mgr) => {
      for (const item of matchedLogs) {
        const ins: Array<{ id: string }> = await mgr.query(
          `
          INSERT INTO transfers (
            network, tx_hash, direction, source, block_number, block_hash, block_time,
            deposit_bytes, from_address, asset, amount, fee_amount, fee_to, method, status, role, match, digest
          ) VALUES (
            $1, $2, 'in', $3, $4, $5, $6,
            $7, $8, $9, $10, 0, NULL, 'log', 'detected', 'payment', $11, $12
          )
          ON CONFLICT (network, tx_hash, direction, source) DO NOTHING
          RETURNING id::text AS id
          `,
          [
            network,
            normalizedTxHash,
            item.source,
            blockNum.toString(10),
            blockHash,
            blockTime,
            payment.depositBytes,
            item.from,
            item.asset,
            item.amount.toString(10),
            item.match,
            item.match === 'wrong_network' ? payment.digest : null,
          ],
        );
        if (ins.length > 0) {
          recorded += 1;
          if (item.match === 'wrong_network') {
            await applyTransition(mgr, payment.digest, {
              kind: 'transfer',
              network,
              txHash: normalizedTxHash,
              source: item.source,
            });
          }
        }
      }
    });

    if (recorded > 0) {
      await invalidateCachedPayerProjection(this.runtime.redis, payment.digest.toString('hex'));
    }

    return {
      recorded,
      transfers: matchedLogs.map((item) => ({
        network,
        tx_hash: normalizedTxHash,
        source: item.source,
        asset: item.asset,
        amount: item.amount.toString(10),
        status: 'detected',
        match: item.match,
      })),
    };
  }

  /**
   * `GET /v2/forwards` — Owner-scoped Forwards (Payouts) reconciliation ledger (`API-06`, `D-172`).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get('forwards')
  @ApiOperation({ summary: 'Owner-scoped Forwards (Payouts) reconciliation ledger (JSON or CSV)' })
  @ApiQuery({ name: 'network', required: false })
  @ApiQuery({ name: 'asset', required: false })
  @ApiQuery({ name: 'livemode', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'format', required: false, enum: ['json', 'csv'] })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, type: ForwardListResponseDto })
  async listForwards(
    @Req() req: ZkpayRequest,
    @Res() res: Response,
    @Query('network') network?: string,
    @Query('asset') asset?: string,
    @Query('livemode') livemodeRaw?: string,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
    @Query('format') format?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ): Promise<void> {
    const scope = requireOwnerScope(req);
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : 25;
    const livemode =
      livemodeRaw === 'true' ? true : livemodeRaw === 'false' ? false : undefined;
    const from =
      fromRaw !== undefined && !Number.isNaN(Date.parse(fromRaw)) ? new Date(fromRaw) : undefined;
    const to =
      toRaw !== undefined && !Number.isNaN(Date.parse(toRaw)) ? new Date(toRaw) : undefined;

    const result = await listOwnerForwards(this.runtime.dataSource.manager, scope, {
      ...(network !== undefined && network.length > 0 ? { network } : {}),
      ...(asset !== undefined && asset.length > 0 ? { asset } : {}),
      ...(livemode !== undefined ? { livemode } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      limit: Number.isFinite(limit) ? limit : 25,
      ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
    });

    if (format === 'csv') {
      const header =
        'network,tx_hash,asset,destination,swept_by,block_time,gross_amount,fee_amount,net_amount,payment_ids,payment_refs';
      const lines = result.data.map((row) =>
        [
          csvEscape(row.network),
          csvEscape(row.tx_hash),
          csvEscape(row.asset),
          csvEscape(row.destination),
          csvEscape(row.swept_by),
          csvEscape(row.block_time),
          csvEscape(row.gross_amount),
          csvEscape(row.fee_amount),
          csvEscape(row.net_amount),
          csvEscape(row.payments.map((p) => p.id).join(';')),
          csvEscape(row.payments.map((p) => p.ref).join(';')),
        ].join(','),
      );
      res
        .status(200)
        .setHeader('content-type', 'text/csv; charset=utf-8')
        .setHeader('content-disposition', 'attachment; filename="zkpay-forwards.csv"')
        .send(`${header}\n${lines.join('\n')}\n`);
      return;
    }

    res.status(200).json({ data: result.data, next_cursor: result.nextCursor });
  }

  /**
   * `GET /v2/transfers?network=&tx_hash=` — Public TxID problem-solver lookup (`API-06`, batched).
   * Never exposes full payment ID or metadata; only `{ ref, status, network }`.
   */
  @Public()
  @Get('transfers')
  @ApiOperation({ summary: 'Look up recorded transfers by (network, tx_hash) without leaking IDs' })
  @ApiQuery({ name: 'network', required: true })
  @ApiQuery({ name: 'tx_hash', required: true })
  async lookupTransfers(
    @Query('network') network?: string,
    @Query('tx_hash') txHash?: string,
  ) {
    if (network === undefined || network.length === 0 || txHash === undefined || txHash.length === 0) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Query parameters "network" and "tx_hash" are required.',
      );
    }
    const normalizedHash = canonicalTxHashForNetwork(network, txHash);
    const rows = await this.runtime.dataSource
      .getRepository(TransferEntity)
      .createQueryBuilder('t')
      .where('t.network = :network', { network })
      .andWhere('t.tx_hash = :txHash', { txHash: normalizedHash })
      .andWhere(`t.direction = 'in'`)
      .orderBy('t.source', 'ASC')
      .getMany();

    const digests = rows
      .map((r) => r.digest)
      .filter((d): d is Buffer => d !== null);
    const payByDigest = new Map<string, PaymentEntity>();
    if (digests.length > 0) {
      const pays = await this.runtime.dataSource
        .getRepository(PaymentEntity)
        .createQueryBuilder('p')
        .where('p.digest = ANY(:digests)', { digests })
        .getMany();
      for (const p of pays) {
        payByDigest.set(p.digest.toString('hex'), p);
      }
    }

    const data = rows.map((row) => {
      const pay = row.digest !== null ? payByDigest.get(row.digest.toString('hex')) : undefined;
      return {
        network: row.network,
        tx_hash: row.txHash,
        source: row.source,
        asset: row.asset,
        amount: row.amount,
        status: row.status,
        payment:
          pay !== undefined
            ? {
                ref: formatPaymentRefWithHyphen(pay.ref),
                status: pay.status,
                network: pay.network,
              }
            : null,
      };
    });
    return { data };
  }

  /**
   * `GET /v2/exports?from=&to=&format=csv|json` — Owner-scoped CSV/JSON payment export (`API-15`, `D-175`).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get('exports')
  @ApiOperation({ summary: 'Export caller merchant payments in CSV or JSON (OwnerScope + D-175 isolated)' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'format', required: false, enum: ['csv', 'json'] })
  async exportPayments(
    @Req() req: ZkpayRequest,
    @Res() res: Response,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
    @Query('format') format?: string,
  ): Promise<void> {
    const scope = requireOwnerScope(req);
    const from =
      fromRaw !== undefined && !Number.isNaN(Date.parse(fromRaw)) ? new Date(fromRaw) : undefined;
    const to =
      toRaw !== undefined && !Number.isNaN(Date.parse(toRaw)) ? new Date(toRaw) : undefined;

    const all: PaymentEntity[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const batch = await listOwnerPayments(this.runtime.dataSource.manager, scope, {
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        limit: 100,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      all.push(...batch.data);
      if (batch.nextCursor === null) break;
      cursor = batch.nextCursor;
    }

    if (format === 'json') {
      const hydrated = await this.hydratePayments(all, true);
      res.status(200).json({ data: hydrated });
      return;
    }

    const header =
      'id,ref,network,asset,amount,received_confirmed,status,settlement_status,livemode,merchant_reference,resolution,refund_tx_hash,created_at';
    const lines = all.map((p) =>
      [
        csvEscape(encodeId(p.idBytes)),
        csvEscape(formatPaymentRefWithHyphen(p.ref)),
        csvEscape(p.network),
        csvEscape(p.asset),
        csvEscape(p.amount),
        csvEscape(p.receivedConfirmed),
        csvEscape(p.status),
        csvEscape(p.settlementStatus),
        p.livemode ? 'true' : 'false',
        csvEscape(p.merchantReference),
        csvEscape(p.resolution),
        csvEscape(p.refundTxHash),
        csvEscape(formatUtcSeconds(p.createdAt)),
      ].join(','),
    );
    res
      .status(200)
      .setHeader('content-type', 'text/csv; charset=utf-8')
      .setHeader('content-disposition', 'attachment; filename="zkpay-payments.csv"')
      .send(`${header}\n${lines.join('\n')}\n`);
  }
}
