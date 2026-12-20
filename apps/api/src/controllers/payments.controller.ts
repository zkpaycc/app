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
import {
  AssetPolicyEntity,
  MerchantSettingsEntity,
  OrderEntity,
  OrderPaymentEntity,
  PaymentEntity,
  PrefundRequestEntity,
  SettlementEntity,
  TransferEntity,
  applyTransition,
  buildPayerProjectionFromEntities,
  getOwnerPaymentByDigest,
  listOwnerForwards,
  listOwnerPayments,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  formatPaymentRefWithHyphen,
  formatUtcSeconds,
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
  familyNameByCode,
  paymentRef,
  toCaip10,
  toCaip19,
  type DecodedId,
  type VerifiedAnchor,
} from '@zkpay/core';
import { formatSolanaAddress } from '@zkpay/family-solana';
import { SUI_NETWORK_REF_MAP } from '@zkpay/registry';
import type { Response } from 'express';
import { Owner, Public, Scopes, requireOwnerScope, tryGetOwnerScope } from '../auth/decorators.js';
import type { ZkpayRequest } from '../common/http.types.js';
import {
  ForwardListResponseDto,
  PaymentListResponseDto,
  PaymentResponseDto,
  RegisterPaymentRequestDto,
  ResolutionRequestDto,
} from '../openapi/dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_KINDS = new Set(['single', 'reusable', 'per_customer']);
const VALID_RESOLUTIONS = new Set(['marked_paid', 'refunded', 'ignored']);
const POLICY_STALE_MS = 24 * 60 * 60 * 1000;
const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function parsePaymentKeyToDigest(key: string): Buffer {
  if (DIGEST_HEX_RE.test(key)) {
    return Buffer.from(key, 'hex');
  }
  try {
    const decoded = decodeId(key);
    return Buffer.from(computeDigest(decoded.payload));
  } catch {
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidKey,
      'Payment key must be a canonical bech32m payment ID or a 64-character lowercase hex digest.',
      { param: 'key' },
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

@ApiTags('Payments & Forwards')
@Controller('v2')
export class PaymentsController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  private async loadProjectionWithOwner(
    payment: PaymentEntity,
    includeOwner: boolean,
  ): Promise<
    PayerPaymentProjection & {
      readonly owner?: {
        readonly merchant_reference: string | null;
        readonly registered_via: string;
        readonly resolution: string | null;
        readonly refund_tx_hash: string | null;
        readonly order_customer: Record<string, unknown> | null;
        readonly deliveries_url: string;
      };
    }
  > {
    const mgr = this.runtime.dataSource.manager;
    const transfers = await mgr
      .getRepository(TransferEntity)
      .createQueryBuilder('t')
      .where('t.digest = :digest', { digest: payment.digest })
      .getMany();
    const settlements = await mgr
      .getRepository(SettlementEntity)
      .createQueryBuilder('s')
      .where('s.digest = :digest', { digest: payment.digest })
      .getMany();
    const orderLink = await mgr
      .getRepository(OrderPaymentEntity)
      .createQueryBuilder('op')
      .where('op.digest = :digest', { digest: payment.digest })
      .getOne();

    const projection = buildPayerProjectionFromEntities(
      payment,
      transfers,
      settlements,
      orderLink?.handle ?? null,
    );

    if (!includeOwner) {
      return projection;
    }

    let orderCustomer: Record<string, unknown> | null = null;
    if (orderLink !== null) {
      const order = await mgr
        .getRepository(OrderEntity)
        .findOneBy({ handle: orderLink.handle });
      orderCustomer = order?.customer ?? null;
    }

    return {
      ...projection,
      owner: {
        merchant_reference: payment.merchantReference,
        registered_via: payment.registeredVia,
        resolution: payment.resolution,
        refund_tx_hash: payment.refundTxHash,
        order_customer: orderCustomer,
        deliveries_url: `/v2/events?payment=${payment.digest.toString('hex')}`,
      },
    };
  }

  private async resolveEffectiveSweepThreshold(network: string, assetId: string): Promise<bigint> {
    const regAsset = this.runtime.registry.client.getAsset(assetId);
    const regThreshold =
      regAsset !== undefined && /^[0-9]+$/.test(regAsset.sweepThreshold)
        ? BigInt(regAsset.sweepThreshold)
        : 0n;
    const policy = await this.runtime.dataSource
      .getRepository(AssetPolicyEntity)
      .findOneBy({ network, asset: assetId });
    if (
      policy !== null &&
      Date.now() - policy.computedAt.getTime() <= POLICY_STALE_MS &&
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

    // Rate limits: 30/min anon IP, 600/min merchant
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
    const family = familyNameByCode(fields.family);

    // Check 3: Family & scheme routing
    const adapter = this.runtime.registry.adapterSet.getByCode(fields.family);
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
    if (
      this.runtime.registry.enabledNetworks.size > 0 &&
      !this.runtime.registry.isNetworkEnabled(regNetwork.caip2)
    ) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.networkNotActive,
        `Network "${regNetwork.caip2}" is not enabled on this server.`,
        { param: 'id' },
      );
    }
    const deployment = this.runtime.registry.client.getSchemeDeployment(
      regNetwork.caip2,
      schemeName,
    );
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
        'Payment ID anchor does not match the active registry anchor for this network.',
        { param: 'id' },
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

    // Check 6: Terms (must-understand unknown tags, registry asset, quote_expiry >= 60s)
    if (decoded.unknownTerms.some((t) => t.mustUnderstand)) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unknownTerm,
        'Payment ID contains an unknown must-understand term.',
        { param: 'id' },
      );
    }

    const caip19 = toCaip19(family, fields.networkRef, decoded.terms.asset, SUI_NETWORK_REF_MAP);
    const regAsset =
      caip19 !== undefined ? this.runtime.registry.client.getAsset(caip19) : undefined;
    if (regAsset === undefined || regAsset.network !== regNetwork.caip2) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.assetNotSupported,
        'Asset is not in the official registry for this network (custom tokens run permissionlessly in protocol mode via @zkpay/sdk).',
        { param: 'id' },
      );
    }

    let quoteExpiryDate: Date | null = null;
    if (decoded.terms.quoteExpiry !== undefined) {
      const expiryMs = Number(decoded.terms.quoteExpiry) * 1000;
      if (expiryMs < Date.now() + 60_000) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.quoteExpired,
          'quote_expiry must be at least 60 seconds in the future at registration.',
          { param: 'id' },
        );
      }
      quoteExpiryDate = new Date(expiryMs);
    }

    // Check 7: Kind rules
    const hasAmount = decoded.terms.amount !== undefined;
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
    const isNativeEip155 = family === 'eip155' && decoded.terms.asset === undefined;
    if (kind === 'single' && !hasAmount) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.kindNotSupported,
        'Kind "single" requires an amount term in the payment ID.',
        { param: 'kind' },
      );
    }
    if ((kind === 'reusable' || kind === 'per_customer') && isNativeEip155) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.kindNotSupported,
        'Reusable and per_customer kinds are not supported for native EVM coin (D-40).',
        { param: 'kind' },
      );
    }

    // Check 8: Destination validation (shared API-04 library + D-111 check)
    const destDisplay = adapter.formatAddress(fields.destination, fields.networkRef);
    const destCaip10 =
      toCaip10(family, fields.networkRef, destDisplay, SUI_NETWORK_REF_MAP) ??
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

    const termsOffset =
      3 +
      1 +
      fields.networkRef.length +
      1 +
      fields.anchor.length +
      1 +
      fields.destination.length +
      16;
    const rawTermsBytes = Buffer.from(decoded.payload.subarray(termsOffset));

    let toleranceBps = 0;
    if (ownerScope !== null) {
      const settings = await this.runtime.dataSource
        .getRepository(MerchantSettingsEntity)
        .findOneBy({ merchantId: ownerScope.merchantId });
      toleranceBps = settings?.toleranceBps ?? 0;
    }

    const registeredVia =
      req.auth.kind === 'api_key'
        ? `api_key:${req.auth.prefix}`
        : req.auth.kind === 'session'
          ? `session:${req.auth.account}`
          : 'anonymous';

    const watchedDepositAddr =
      family === 'eip155'
        ? derivedDeposit.address.toLowerCase()
        : derivedDeposit.address;

    const txOutcome = await this.runtime.dataSource.transaction(async (mgr) => {
      const existing = await mgr
        .getRepository(PaymentEntity)
        .findOneBy({ digest: digestBytes });

      if (existing !== null) {
        if (ownerScope === null) {
          return { created: false as const, payment: existing, includeOwner: false };
        }
        if (existing.merchantId === ownerScope.merchantId) {
          return { created: false as const, payment: existing, includeOwner: true };
        }
        // D-173: NO unauthenticated claim rule!
        throw new ApiDomainError(
          409,
          API_ERROR_CODES.paymentAlreadyRegistered,
          'This payment ID is already registered.',
        );
      }

      const inserted = await mgr.getRepository(PaymentEntity).save({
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

      // Insert watched_deposits rows (deposit + Solana ATAs + Solana digest reference key)
      await mgr.query(
        `
        INSERT INTO watched_deposits (digest, family, network, address, kind, asset, tier)
        VALUES ($1, $2, $3, $4, 'deposit', NULL, 'hot')
        ON CONFLICT (digest, address) DO NOTHING
        `,
        [digestBytes, family, regNetwork.caip2, watchedDepositAddr],
      );

      if (family === 'solana') {
        const refKey = formatSolanaAddress(digestBytes);
        await mgr.query(
          `
          INSERT INTO watched_deposits (digest, family, network, address, kind, asset, tier)
          VALUES ($1, 'solana', $2, $3, 'reference', NULL, 'hot')
          ON CONFLICT (digest, address) DO NOTHING
          `,
          [digestBytes, regNetwork.caip2, refKey],
        );
        const tokenAccounts = derivedDeposit.extras.tokenAccounts;
        if (tokenAccounts !== undefined) {
          for (const [assetCaip19, ataAddr] of Object.entries(tokenAccounts)) {
            await mgr.query(
              `
              INSERT INTO watched_deposits (digest, family, network, address, kind, asset, tier)
              VALUES ($1, 'solana', $2, $3, 'ata', $4, 'hot')
              ON CONFLICT (digest, address) DO NOTHING
              `,
              [digestBytes, regNetwork.caip2, ataAddr, assetCaip19],
            );
          }
        }
      }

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

      await mgr.query(`SELECT pg_notify('watched_deposits', $1)`, [digestHex]);
      return { created: true as const, payment: inserted, includeOwner: ownerScope !== null };
    });

    const payload = await this.loadProjectionWithOwner(txOutcome.payment, txOutcome.includeOwner);
    if (txOutcome.created) {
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
   * `GET /v2/payments` — Owner-only keyset-paginated list (`API-06`, `AUTH-03`, `D-175`).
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

    const hydrated = await Promise.all(data.map((p) => this.loadProjectionWithOwner(p, true)));
    return { data: hydrated, next_cursor: nextCursor };
  }

  /**
   * `GET /v2/payments/:key` — Public payer projection (+ `owner` block ONLY for owner & matching key mode).
   */
  @Public()
  @Scopes('payments:read')
  @Get('payments/:key')
  @ApiOperation({ summary: 'Read a payment by canonical ID or 64-hex digest' })
  @ApiResponse({ status: 200, type: PaymentResponseDto })
  async getPayment(@Req() req: ZkpayRequest, @Param('key') key: string) {
    const digestBytes = parsePaymentKeyToDigest(key);
    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: digestBytes });
    if (payment === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    const ownerScope = tryGetOwnerScope(req);
    let includeOwner = false;
    if (ownerScope !== null) {
      const owned = await getOwnerPaymentByDigest(
        this.runtime.dataSource.manager,
        ownerScope,
        digestBytes,
      );
      includeOwner = owned !== null;
    }

    // Track checkout activity asynchronously for the sweeper's D-40 30-min deploy hold
    void this.runtime.dataSource
      .query(
        `UPDATE payments SET last_checkout_activity_at = now()
         WHERE digest = $1 AND (last_checkout_activity_at IS NULL OR last_checkout_activity_at < now() - interval '60 seconds')`,
        [digestBytes],
      )
      .catch(() => {});

    return this.loadProjectionWithOwner(payment, includeOwner);
  }

  /**
   * `GET /v2/payments/:key/stream` — Live SSE stream (`API-06`, `D-40`).
   */
  @Public()
  @Get('payments/:key/stream')
  @ApiOperation({ summary: 'Stream live payer projection updates over Server-Sent Events (SSE)' })
  async streamPayment(
    @Req() req: ZkpayRequest,
    @Res() res: Response,
    @Param('key') key: string,
  ): Promise<void> {
    const digestBytes = parsePaymentKeyToDigest(key);
    const digestHex = digestBytes.toString('hex');
    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: digestBytes });
    if (payment === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
    }

    // Touch checkout activity on stream open
    void this.runtime.dataSource
      .query(`UPDATE payments SET last_checkout_activity_at = now() WHERE digest = $1`, [
        digestBytes,
      ])
      .catch(() => {});

    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders();

    const snapshot = await this.loadProjectionWithOwner(payment, false);
    res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

    const unregister = this.runtime.registerSseStream(digestHex, res);
    const channel = `payment:${digestHex}`;
    const sub = this.runtime.subscriberRedis;

    const onRedisMessage = (ch: string, rawMsg: string): void => {
      if (ch !== channel || res.writableEnded) return;
      let seqId: string | undefined;
      try {
        const parsed = JSON.parse(rawMsg) as { seq?: string | number };
        if (parsed.seq !== undefined) seqId = String(parsed.seq);
      } catch {
        // ignore
      }
      void this.runtime.dataSource
        .getRepository(PaymentEntity)
        .findOneBy({ digest: digestBytes })
        .then(async (fresh) => {
          if (fresh === null || res.writableEnded) return;
          const proj = await this.loadProjectionWithOwner(fresh, false);
          const idLine = seqId !== undefined ? `id: ${seqId}\n` : '';
          res.write(`${idLine}event: payment\ndata: ${JSON.stringify(proj)}\n\n`);
        })
        .catch(() => {});
    };

    if (sub !== undefined) {
      sub.on('message', onRedisMessage);
      void sub.subscribe(channel).catch(() => {});
    }

    const keepAliveTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keep-alive\n\n');
      }
    }, 25_000);
    keepAliveTimer.unref();

    const activityTimer = setInterval(() => {
      void this.runtime.dataSource
        .query(`UPDATE payments SET last_checkout_activity_at = now() WHERE digest = $1`, [
          digestBytes,
        ])
        .catch(() => {});
    }, 60_000);
    activityTimer.unref();

    req.on('close', () => {
      clearInterval(keepAliveTimer);
      clearInterval(activityTimer);
      unregister();
      if (sub !== undefined) {
        sub.off('message', onRedisMessage);
        if ((this.runtime.sseStreams.get(digestHex)?.size ?? 0) === 0) {
          void sub.unsubscribe(channel).catch(() => {});
        }
      }
    });
  }

  /**
   * `POST /v2/payments/:key/resolution` — Manual exception resolution (`API-06`, `D-172` refund_tx_hash).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:write')
  @Post('payments/:key/resolution')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record or clear manual merchant resolution (with optional refund_tx_hash)' })
  @ApiBody({ type: ResolutionRequestDto })
  async setResolution(
    @Req() req: ZkpayRequest,
    @Param('key') key: string,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const digestBytes = parsePaymentKeyToDigest(key);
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
    return this.loadProjectionWithOwner(saved, true);
  }

  /**
   * `POST /v2/payments/:key/prefund` — Request deposit ATA pre-funding (`API-10`, `SWP-12`, `D-156`).
   * Fails closed with `503` if Redis is down.
   */
  @Public()
  @Post('payments/:key/prefund')
  @ApiOperation({ summary: 'Request deposit pre-funding (e.g., Solana deposit ATA creation)' })
  async requestPrefund(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('key') key: string,
  ) {
    const digestBytes = parsePaymentKeyToDigest(key);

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

    // Touch checkout activity for D-40 hold
    void this.runtime.dataSource
      .query(`UPDATE payments SET last_checkout_activity_at = now() WHERE digest = $1`, [
        digestBytes,
      ])
      .catch(() => {});

    if (payment.merchantId === null) {
      res.status(200);
      return { status: 'not_eligible', why: 'anonymous' };
    }
    if (payment.kind !== 'single' || payment.amount === null || payment.status !== 'waiting') {
      res.status(200);
      return { status: 'not_eligible', why: 'not_waiting' };
    }

    // At launch only Solana SPL token payments need `solana_ata` pre-funding (`D-156`, `D-159`)
    const isSolanaToken =
      payment.family === 'solana' && !payment.asset.includes('/slip44:501');
    if (!isSolanaToken) {
      res.status(200);
      return { status: 'not_needed' };
    }

    const existing = await this.runtime.dataSource
      .getRepository(PrefundRequestEntity)
      .findOneBy({ digest: digestBytes, reason: 'solana_ata' });
    if (existing !== null) {
      res.status(200);
      return {
        status: existing.status,
        reason: existing.reason,
        request_id: existing.id,
      };
    }

    const created = await this.runtime.dataSource.transaction(async (mgr) => {
      const row = await mgr.getRepository(PrefundRequestEntity).save({
        digest: digestBytes,
        network: payment.network,
        reason: 'solana_ata',
        status: 'queued',
        requestedIpHash: req.clientIpHash,
      });
      await mgr.query(`SELECT pg_notify('prefund_requests', $1)`, [row.id]);
      return row;
    });

    res.status(202);
    return {
      status: 'queued',
      reason: created.reason,
      request_id: created.id,
    };
  }

  /**
   * `POST /v2/payments/:key/recover` — Wrong-network EVM payment recovery lookup (`MON-05`, `D-126`).
   */
  @Owner('owner', 'staff')
  @Scopes('payments:write')
  @Post('payments/:key/recover')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record a wrong-network EVM transfer from chain receipt (never auto-forwards)' })
  async recoverWrongNetwork(
    @Req() req: ZkpayRequest,
    @Param('key') key: string,
    @Body() body: Record<string, unknown>,
  ) {
    const scope = requireOwnerScope(req);
    const digestBytes = parsePaymentKeyToDigest(key);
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
    const txHash = typeof body['tx_hash'] === 'string' ? body['tx_hash'].toLowerCase() : '';
    const regNet = this.runtime.registry.client.getNetwork(network);
    if (regNet === undefined || regNet.family !== 'eip155' || payment.family !== 'eip155') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.recoverNetworkInvalid,
        `Network "${network}" is not a valid eip155 registry network for this payment.`,
        { param: 'network' },
      );
    }
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, 'Invalid EVM tx_hash.', {
        param: 'tx_hash',
      });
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

    interface EvmReceipt {
      status?: string;
      blockNumber?: string;
      blockHash?: string;
      logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
    }
    let receipt: EvmReceipt | null;
    try {
      const res = await pool.jsonRpc<EvmReceipt | null>(
        'eth_getTransactionReceipt',
        [txHash],
        { methodClass: 'block' },
      );
      receipt = res.value;
    } catch {
      receipt = null;
    }

    if (receipt === null || receipt.blockNumber === undefined || receipt.blockHash === undefined) {
      throw new ApiDomainError(
        404,
        API_ERROR_CODES.transactionNotFound,
        'Transaction receipt not found on target network.',
      );
    }
    if (receipt.status !== '0x1') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.transactionNotToDeposit,
        'Transaction reverted on chain.',
      );
    }

    const depLower = payment.depositAddress.toLowerCase();
    const depTopic = `0x000000000000000000000000${depLower.slice(2)}`;
    const matchedLogs: Array<{
      readonly source: string;
      readonly asset: string;
      readonly amount: bigint;
      readonly from: string | null;
      readonly match: 'wrong_network' | 'unknown_asset';
    }> = [];

    const logs = receipt.logs ?? [];
    for (let i = 0; i < logs.length; i += 1) {
      const log = logs[i];
      if (
        log?.topics?.length === 3 &&
        log.topics[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC &&
        log.topics[2]?.toLowerCase() === depTopic &&
        typeof log.address === 'string' &&
        typeof log.data === 'string' &&
        log.data.length === 66
      ) {
        const tokenCaip19 = `${network}/erc20:${log.address.toLowerCase()}`;
        const regAsset = this.runtime.registry.client.getAsset(tokenCaip19);
        const fromHex = log.topics[1];
        const fromAddr =
          fromHex !== undefined && fromHex.length === 66
            ? `${network}:0x${fromHex.slice(26).toLowerCase()}`
            : null;
        matchedLogs.push({
          source: `log:${String(i)}`,
          asset: regAsset?.id ?? tokenCaip19,
          amount: BigInt(log.data),
          from: fromAddr,
          match: regAsset !== undefined ? 'wrong_network' : 'unknown_asset',
        });
      }
    }

    if (matchedLogs.length === 0) {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.transactionNotToDeposit,
        'Transaction did not credit this payment deposit address.',
      );
    }

    const blockNum = BigInt(receipt.blockNumber);
    const blockHash = receipt.blockHash.toLowerCase();
    const blockTime = new Date();
    let recorded = 0;

    await this.runtime.dataSource.transaction(async (mgr) => {
      for (const item of matchedLogs) {
        const ins: Array<{ id: string }> = await mgr.query(
          `
          INSERT INTO transfers (
            network, tx_hash, source, block_number, block_hash, block_time,
            deposit_bytes, from_address, asset, amount, method, status, role, match, digest
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, 'log', 'detected', 'payment', $11, $12
          )
          ON CONFLICT (network, tx_hash, source) DO NOTHING
          RETURNING id::text AS id
          `,
          [
            network,
            txHash,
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
              txHash,
              source: item.source,
            });
          }
        }
      }
    });

    return {
      recorded,
      transfers: matchedLogs.map((item) => ({
        network,
        tx_hash: txHash,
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
        'network,tx_hash,asset,destination,swept_by,block_time,gross_amount,fee_amount,net_amount,payment_refs';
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
   * `GET /v2/transfers?network=&tx_hash=` — Public TxID problem-solver lookup (`API-06`).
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
    const normalizedHash = network.startsWith('eip155:') ? txHash.toLowerCase() : txHash;
    const rows = await this.runtime.dataSource
      .getRepository(TransferEntity)
      .createQueryBuilder('t')
      .where('t.network = :network', { network })
      .andWhere('t.tx_hash = :txHash', { txHash: normalizedHash })
      .orderBy('t.source', 'ASC')
      .getMany();

    const data = [];
    for (const row of rows) {
      let paymentSummary: { readonly ref: string; readonly status: string; readonly network: string } | null = null;
      if (row.digest !== null) {
        const pay = await this.runtime.dataSource
          .getRepository(PaymentEntity)
          .findOneBy({ digest: row.digest });
        if (pay !== null) {
          paymentSummary = {
            ref: formatPaymentRefWithHyphen(pay.ref),
            status: pay.status,
            network: pay.network,
          };
        }
      }
      data.push({
        network: row.network,
        tx_hash: row.txHash,
        source: row.source,
        asset: row.asset,
        amount: row.amount,
        status: row.status,
        payment: paymentSummary,
      });
    }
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
      const hydrated = await Promise.all(all.map((p) => this.loadProjectionWithOwner(p, true)));
      res.status(200).json({ data: hydrated });
      return;
    }

    const header =
      'digest,ref,network,asset,amount,received_confirmed,status,settlement_status,livemode,merchant_reference,resolution,refund_tx_hash,created_at';
    const lines = all.map((p) =>
      [
        csvEscape(p.digest.toString('hex')),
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
