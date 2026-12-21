import { randomInt } from 'node:crypto';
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
import { getChainFamilyByTxRequestChannel } from '@app/chain';
import {
  OrderEntity,
  PaymentEntity,
  TransferEntity,
  buildPayerProjectionFromEntities,
  getOwnerPaymentByDigest,
  invalidateCachedPayerProjection,
  listOwnerOrders,
  unwrapReturningRows,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  formatUtcSeconds,
  validateDestination,
} from '@app/domain';
import { decodeId, digest as computeDigest, encodeId } from '@zkpay/core';
import type { Response } from 'express';
import { Owner, Public, Scopes, requireOwnerScope, tryGetOwnerScope } from '../auth/decorators.js';
import type { ZkpayRequest } from '../common/http.types.js';
import {
  CreateOrderRequestDto,
  OrderListResponseDto,
  OrderResponseDto,
  ValidateDestinationRequestDto,
} from '../openapi/dto.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;
const HANDLE_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const PAID_STATUSES = new Set(['paid', 'paid_within_tolerance', 'paid_late', 'overpaid']);
const USD_PEGGED_SYMBOLS = new Set(['USDC', 'USDT']);

function generateOrderHandle(): string {
  let out = '';
  for (let i = 0; i < 12; i += 1) {
    out += CROCKFORD[randomInt(32)] ?? '0';
  }
  return out;
}

function parsePaymentRefToDigest(input: string): Buffer {
  const stripped = input.replace(/^0x/i, '').toLowerCase();
  if (DIGEST_HEX_RE.test(stripped)) {
    return Buffer.from(stripped, 'hex');
  }
  try {
    const decoded = decodeId(input);
    return Buffer.from(computeDigest(decoded.payload));
  } catch {
    throw new ApiDomainError(
      400,
      API_ERROR_CODES.invalidKey,
      `Invalid payment digest or ID "${input}".`,
      { param: 'payments' },
    );
  }
}

@ApiTags('Orders, Validation & Public Utilities')
@Controller()
export class OrdersAndPublicController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  /**
   * Batched order hydrator (zero N+1): fetches all member payments + all unified transfers in 2
   * queries total regardless of page size or number of member payments.
   */
  private async hydrateOrders(orders: readonly OrderEntity[], includeCustomer: boolean) {
    if (orders.length === 0) return [];
    const mgr = this.runtime.dataSource.manager;
    const handles = orders.map((o) => o.handle);

    const memberPayments = await mgr
      .getRepository(PaymentEntity)
      .createQueryBuilder('p')
      .where('p.order_handle = ANY(:handles)', { handles })
      .orderBy('p.order_handle', 'ASC')
      .addOrderBy('p.order_position', 'ASC')
      .getMany();

    const digests = memberPayments.map((p) => p.digest);
    const allTransfers =
      digests.length > 0
        ? await mgr
            .getRepository(TransferEntity)
            .createQueryBuilder('t')
            .where('t.digest = ANY(:digests)', { digests })
            .getMany()
        : [];

    const transfersByDigest = new Map<string, TransferEntity[]>();
    for (const t of allTransfers) {
      if (t.digest === null) continue;
      const hex = t.digest.toString('hex');
      const list = transfersByDigest.get(hex);
      if (list !== undefined) list.push(t);
      else transfersByDigest.set(hex, [t]);
    }

    const paymentsByHandle = new Map<string, PaymentEntity[]>();
    for (const p of memberPayments) {
      if (p.orderHandle === null) continue;
      const list = paymentsByHandle.get(p.orderHandle);
      if (list !== undefined) list.push(p);
      else paymentsByHandle.set(p.orderHandle, [p]);
    }

    return orders.map((order) => {
      const members = paymentsByHandle.get(order.handle) ?? [];
      let paidCount = 0;
      const projections = members.map((payment) => {
        if (PAID_STATUSES.has(payment.amountStatus)) paidCount += 1;
        return buildPayerProjectionFromEntities(
          payment,
          transfersByDigest.get(payment.digest.toString('hex')) ?? [],
          order.handle,
        );
      });
      const status = paidCount === 0 ? 'open' : paidCount === 1 ? 'paid' : 'paid_multiple';
      return {
        handle: order.handle,
        status,
        label: order.label,
        line_items: order.lineItems,
        fiat:
          order.fiatCurrency !== null && order.fiatTotal !== null
            ? { currency: order.fiatCurrency.trim(), total: order.fiatTotal }
            : null,
        due_date: order.dueDate,
        ...(includeCustomer ? { customer: order.customer } : {}),
        payments: projections,
        short_url: `${this.runtime.config.PAY_ORIGIN}/o/${order.handle}`,
        created_at: formatUtcSeconds(order.createdAt),
      };
    });
  }

  // ------------------------------------------------------------------
  // Orders (`API-08`)
  // ------------------------------------------------------------------

  @Public()
  @Scopes('payments:write')
  @Post('v2/orders')
  @HttpCode(201)
  @ApiOperation({ summary: 'Group 1 to 10 registered payment IDs under a 12-char Crockford handle' })
  @ApiBody({ type: CreateOrderRequestDto })
  @ApiResponse({ status: 201, type: OrderResponseDto })
  async createOrder(@Req() req: ZkpayRequest, @Body() body: Record<string, unknown>) {
    const ownerScope = tryGetOwnerScope(req);
    if (!Array.isArray(body['payments']) || body['payments'].length < 1 || body['payments'].length > 10) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'payments must be an array of 1 to 10 registered payment IDs or digests.',
        { param: 'payments' },
      );
    }

    const digests = (body['payments'] as unknown[]).map((item) => {
      if (typeof item !== 'string') {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'Every entry in payments must be a string.',
          { param: 'payments' },
        );
      }
      return parsePaymentRefToDigest(item);
    });

    if (ownerScope === null && body['customer'] !== undefined && body['customer'] !== null) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Anonymous orders cannot carry customer data.',
        { param: 'customer' },
      );
    }

    const label =
      typeof body['label'] === 'string' && body['label'].length > 0 ? body['label'] : null;
    if (label !== null && label.length > 200) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'label must be at most 200 characters.',
        { param: 'label' },
      );
    }

    let fiatCurrency: string | null = null;
    let fiatTotal: string | null = null;
    if (body['fiat'] !== undefined && body['fiat'] !== null) {
      const f = body['fiat'] as Record<string, unknown>;
      if (
        typeof f['currency'] !== 'string' ||
        !/^[A-Z]{3}$/.test(f['currency']) ||
        typeof f['total'] !== 'string' ||
        !/^[0-9]+(\.[0-9]{1,4})?$/.test(f['total'])
      ) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'fiat must contain 3-letter ISO currency and numeric total (up to 4 decimals).',
          { param: 'fiat' },
        );
      }
      fiatCurrency = f['currency'];
      fiatTotal = f['total'];
    }

    const lineItems = Array.isArray(body['line_items']) ? (body['line_items'] as unknown[]) : [];
    const customer =
      ownerScope !== null && typeof body['customer'] === 'object' && body['customer'] !== null
        ? (body['customer'] as Record<string, unknown>)
        : null;
    const dueDate =
      typeof body['due_date'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body['due_date'])
        ? body['due_date']
        : null;

    // Verify all member payments exist, belong to caller (or all anonymous), and match API key mode (`D-175`)
    for (const d of digests) {
      if (ownerScope !== null) {
        const pay = await this.runtime.dataSource
          .getRepository(PaymentEntity)
          .findOneBy({ digest: d });
        if (pay === null || pay.merchantId !== ownerScope.merchantId) {
          throw new ApiDomainError(
            404,
            API_ERROR_CODES.notFound,
            `Payment ${d.toString('hex')} not found.`,
          );
        }
        if (req.auth.kind === 'api_key') {
          const keyIsLive = !req.auth.testMode;
          if (pay.livemode !== keyIsLive) {
            throw new ApiDomainError(
              403,
              API_ERROR_CODES.forbidden,
              'API key mode does not match one or more payments in this order.',
              { details: { reason: 'key_mode_mismatch' } },
            );
          }
        }
        const scoped = await getOwnerPaymentByDigest(
          this.runtime.dataSource.manager,
          ownerScope,
          d,
        );
        if (scoped === null) {
          throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Payment not found.');
        }
      } else {
        const pay = await this.runtime.dataSource
          .getRepository(PaymentEntity)
          .findOneBy({ digest: d });
        if (pay === null || pay.merchantId !== null) {
          throw new ApiDomainError(
            404,
            API_ERROR_CODES.notFound,
            'Anonymous orders may only group anonymously registered payments.',
          );
        }
      }
    }

    const seenDigests = new Set<string>();
    for (const d of digests) {
      const hex = d.toString('hex');
      if (seenDigests.has(hex)) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          `Duplicate payment ${hex} in order payments list.`,
          { param: 'payments' },
        );
      }
      seenDigests.add(hex);
    }

    const handle = generateOrderHandle();
    const savedOrder = await this.runtime.dataSource.transaction(async (mgr) => {
      const order = await mgr.getRepository(OrderEntity).save({
        handle,
        merchantId: ownerScope?.merchantId ?? null,
        label,
        lineItems,
        fiatCurrency,
        fiatTotal,
        customer,
        dueDate,
      });

      for (let pos = 0; pos < digests.length; pos += 1) {
        const digest = digests[pos];
        if (digest === undefined) continue;
        const rawUpdated: unknown = await mgr.query(
          `
          UPDATE payments
          SET order_handle = $1, order_position = $2, updated_at = now()
          WHERE digest = $3 AND order_handle IS NULL
          RETURNING digest
          `,
          [handle, pos, digest],
        );
        const updated = unwrapReturningRows<{ digest: Buffer }>(rawUpdated);
        if (updated.length === 0) {
          throw new ApiDomainError(
            409,
            API_ERROR_CODES.paymentAlreadyRegistered,
            'One or more payments already belong to an existing order.',
            { param: 'payments' },
          );
        }
      }
      return order;
    });

    // Invalidate cached payer projections so `order_handle` reflects immediately
    await Promise.all(
      digests.map((d) => invalidateCachedPayerProjection(this.runtime.redis, d.toString('hex'))),
    );

    const [hydrated] = await this.hydrateOrders([savedOrder], ownerScope !== null);
    return hydrated;
  }

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get('v2/orders')
  @ApiOperation({ summary: 'List caller merchant orders' })
  @ApiResponse({ status: 200, type: OrderListResponseDto })
  async listOrders(
    @Req() req: ZkpayRequest,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const scope = requireOwnerScope(req);
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : 25;
    const { data, nextCursor } = await listOwnerOrders(this.runtime.dataSource.manager, scope, {
      limit: Number.isFinite(limit) ? limit : 25,
      ...(cursor !== undefined && cursor.length > 0 ? { cursor } : {}),
    });
    const hydrated = await this.hydrateOrders(data, true);
    return { data: hydrated, next_cursor: nextCursor };
  }

  @Public()
  @Scopes('payments:read')
  @Get('v2/orders/:handle')
  @ApiOperation({ summary: 'Read public order view by handle (customer visible to owner only)' })
  @ApiResponse({ status: 200, type: OrderResponseDto })
  async getOrder(@Req() req: ZkpayRequest, @Param('handle') handle: string) {
    if (!HANDLE_RE.test(handle)) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Order not found.');
    }
    const order = await this.runtime.dataSource
      .getRepository(OrderEntity)
      .findOneBy({ handle });
    if (order === null) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Order not found.');
    }
    const ownerScope = tryGetOwnerScope(req);
    const isOwner = ownerScope !== null && order.merchantId === ownerScope.merchantId;
    const [hydrated] = await this.hydrateOrders([order], isOwner);
    return hydrated;
  }

  // ------------------------------------------------------------------
  // Short-link redirects (`/r/:digest`, `/o/:handle`, `API-08`)
  // ------------------------------------------------------------------

  @Public()
  @Get('r/:digest')
  @ApiOperation({ summary: '302 redirect from short digest link to hosted /p/<id>' })
  async redirectPayment(@Param('digest') digestParam: string, @Res() res: Response): Promise<void> {
    const clean = digestParam.toLowerCase();
    if (!DIGEST_HEX_RE.test(clean)) {
      res
        .status(404)
        .setHeader('content-type', 'text/plain; charset=utf-8')
        .send('Short links require zkpay registration. Full /p/<id> links work on any mirror.');
      return;
    }
    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: Buffer.from(clean, 'hex') });
    if (payment === null) {
      res
        .status(404)
        .setHeader('content-type', 'text/plain; charset=utf-8')
        .send('Short links require zkpay registration. Full /p/<id> links work on any mirror.');
      return;
    }
    const idText = encodeId(payment.idBytes);
    res.redirect(302, `${this.runtime.config.PAY_ORIGIN}/p/${idText}`);
  }

  @Public()
  @Get('o/:handle')
  @ApiOperation({ summary: '302 redirect from short order handle to hosted /o#<id1>,<id2>,...' })
  async redirectOrder(@Param('handle') handle: string, @Res() res: Response): Promise<void> {
    if (!HANDLE_RE.test(handle)) {
      res.status(404).send('Order handle not found.');
      return;
    }
    const members = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .createQueryBuilder('p')
      .select(['p.idBytes', 'p.orderPosition'])
      .where('p.order_handle = :handle', { handle })
      .orderBy('p.order_position', 'ASC')
      .getMany();
    if (members.length === 0) {
      res.status(404).send('Order handle not found.');
      return;
    }
    const ids = members.map((p) => encodeId(p.idBytes));
    res.redirect(302, `${this.runtime.config.PAY_ORIGIN}/o#${ids.join(',')}`);
  }

  // ------------------------------------------------------------------
  // Destination validation (`API-04`), mismatch incident, risk, quotes, Solana tx
  // ------------------------------------------------------------------

  @Public()
  @Post('v2/destinations/validate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Validate a payout destination and asset list per family (D-111)' })
  @ApiBody({ type: ValidateDestinationRequestDto })
  async validateDest(@Body() body: Record<string, unknown>) {
    const dest = typeof body['destination'] === 'string' ? body['destination'].trim() : '';
    if (dest.length === 0 || !Array.isArray(body['assets'])) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Fields "destination" (CAIP-10 string) and "assets" (string[]) are required.',
      );
    }
    const parts = dest.split(':');
    if (parts.length < 3) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'destination must be a CAIP-10 string (<family>:<chain>:<address>).',
        { param: 'destination' },
      );
    }
    const network = `${parts[0] ?? ''}:${parts[1] ?? ''}`;
    const assets = (body['assets'] as unknown[]).map(String);
    const result = await validateDestination({
      network,
      destination: dest,
      assets,
      registry: this.runtime.registry.client,
      reader: this.runtime.getReader(network),
    });

    if (result.readerFailed) {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Chain RPC unavailable for destination probe; please retry.',
        { retryAfterSeconds: 5 },
      );
    }

    return {
      valid: result.valid,
      errors: result.errors,
      warnings: result.warnings,
      payable_assets: result.payableAssets,
    };
  }

  @Public()
  @Post('v2/incidents/address-mismatch')
  @HttpCode(204)
  @ApiOperation({ summary: 'Report checkout address cross-check mismatch metric (writes nothing to DB)' })
  async reportAddressMismatch(
    @Req() req: ZkpayRequest,
    @Body() body: Record<string, unknown>,
  ): Promise<void> {
    await this.runtime.enforceRateLimit({
      key: `rl:incident:ip:${req.clientIpHash.toString('hex')}`,
      limit: 10,
      windowSeconds: 3_600,
    });

    const allowedKeys = new Set(['family', 'network', 'source']);
    for (const k of Object.keys(body)) {
      if (!allowedKeys.has(k)) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          `Unknown field "${k}" is not permitted on incident reports.`,
          { param: k },
        );
      }
    }
    const family = body['family'];
    const network = body['network'];
    const source = body['source'];
    if (
      typeof family !== 'string' ||
      typeof network !== 'string' ||
      (source !== 'factory' && source !== 'api')
    ) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Fields family, network, and source ("factory" | "api") are required.',
      );
    }
    const key = `${family}:${network}:${source}`;
    this.runtime.mismatchCounters.set(key, (this.runtime.mismatchCounters.get(key) ?? 0) + 1);
  }

  @Public()
  @Get('v2/risk/destination')
  @ApiOperation({ summary: 'Cached, fail-open public threat-intel scam lookup for checkout warning banner (D-160)' })
  @ApiQuery({ name: 'family', required: true })
  @ApiQuery({ name: 'address', required: true })
  async checkDestinationRisk(
    @Query('family') family?: string,
    @Query('address') address?: string,
  ) {
    if (family === undefined || family.length === 0 || address === undefined || address.length === 0) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Query parameters "family" and "address" are required.',
      );
    }

    const cacheKey = `risk:${family}:${address.toLowerCase()}`;
    try {
      const cached = await this.runtime.redis.get(cacheKey);
      if (cached !== null) {
        return JSON.parse(cached) as {
          readonly flagged: boolean;
          readonly source: string | null;
          readonly checked_at: string | null;
        };
      }
    } catch {
      // Fail-open
    }

    const riskUrl = this.runtime.config.RISK_API_URL;
    if (riskUrl === undefined) {
      return { flagged: false, source: null, checked_at: null };
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, 2_000);
      try {
        const resp = await fetch(
          `${riskUrl}?family=${encodeURIComponent(family)}&address=${encodeURIComponent(address)}`,
          { signal: controller.signal },
        );
        if (!resp.ok) {
          return { flagged: false, source: null, checked_at: null };
        }
        const json = (await resp.json()) as { flagged?: boolean; source?: string };
        const out = {
          flagged: Boolean(json.flagged),
          source: typeof json.source === 'string' ? json.source : 'threat_intel',
          checked_at: formatUtcSeconds(new Date()),
        };
        await this.runtime.redis.set(cacheKey, JSON.stringify(out), 'EX', 3_600).catch(() => {});
        return out;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { flagged: false, source: null, checked_at: null };
    }
  }

  @Public()
  @Get('v2/quotes')
  @ApiOperation({ summary: 'Fiat-to-asset quotes (USD stablecoins 1:1 peg first; 503 rates_unavailable if oracle down)' })
  @ApiQuery({ name: 'fiat', required: true, example: 'USD' })
  @ApiQuery({ name: 'amount', required: true, example: '25.00' })
  @ApiQuery({ name: 'assets', required: true })
  getQuotes(
    @Query('fiat') fiat?: string,
    @Query('amount') amountStr?: string,
    @Query('assets') assetsCsv?: string,
  ) {
    if (
      fiat === undefined ||
      !/^[A-Z]{3}$/.test(fiat) ||
      amountStr === undefined ||
      !/^[0-9]+(\.[0-9]{1,6})?$/.test(amountStr) ||
      assetsCsv === undefined ||
      assetsCsv.trim().length === 0
    ) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Query parameters fiat (ISO 4217), amount (decimal), and assets (CSV CAIP-19) are required.',
      );
    }

    const assetIds = assetsCsv
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const expiresAt = formatUtcSeconds(new Date(Date.now() + 900_000));

    const quotes: Array<{
      readonly asset: string;
      readonly amount: string;
      readonly rate: string;
      readonly source: string;
      readonly expires_at: string;
    }> = [];

    for (const assetId of assetIds) {
      const regAsset = this.runtime.registry.client.getAsset(assetId);
      if (regAsset === undefined) {
        throw new ApiDomainError(
          422,
          API_ERROR_CODES.assetNotSupported,
          `Unknown asset "${assetId}".`,
          { param: 'assets' },
        );
      }

      if (fiat === 'USD' && USD_PEGGED_SYMBOLS.has(regAsset.symbol.toUpperCase())) {
        const [wholePart = '0', fracPart = ''] = amountStr.split('.');
        const paddedFrac = fracPart.padEnd(regAsset.decimals, '0').slice(0, regAsset.decimals);
        const atomic =
          BigInt(wholePart) * 10n ** BigInt(regAsset.decimals) +
          (paddedFrac.length > 0 ? BigInt(paddedFrac) : 0n);
        quotes.push({
          asset: regAsset.id,
          amount: atomic.toString(10),
          rate: '1.00',
          source: 'peg',
          expires_at: expiresAt,
        });
      } else {
        throw new ApiDomainError(
          503,
          API_ERROR_CODES.ratesUnavailable,
          `Live fiat quote feed unavailable for ${regAsset.symbol}/${fiat}; fall back to USD stablecoins.`,
          { retryAfterSeconds: 30 },
        );
      }
    }

    return { fiat, amount: amountStr, quotes };
  }

  // ------------------------------------------------------------------
  // Solana Transaction Request (`/api/solana/tx/:digest`, `API-13`, `D-172`)
  // ------------------------------------------------------------------

  @Public()
  @Get('api/solana/tx/:digest')
  @ApiOperation({ summary: 'Solana Pay Transaction Request metadata (short 64-hex digest URL)' })
  async getSolanaTxMeta(@Param('digest') digestParam: string) {
    const clean = digestParam.toLowerCase();
    if (!DIGEST_HEX_RE.test(clean)) {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidKey, 'Invalid 64-hex digest.');
    }
    const txDriver = getChainFamilyByTxRequestChannel('solana');
    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: Buffer.from(clean, 'hex') });
    if (payment === null || txDriver === undefined || payment.family !== txDriver.family) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Solana payment not found.');
    }
    return {
      label: 'zkpay',
      icon: `${this.runtime.config.PAY_ORIGIN}/icon.png`,
    };
  }

  @Public()
  @Post('api/solana/tx/:digest')
  @HttpCode(200)
  @ApiOperation({ summary: 'Build Solana Pay Transaction Request response for registered Solana payment' })
  async postSolanaTx(
    @Param('digest') digestParam: string,
    @Body() body: Record<string, unknown>,
  ) {
    const clean = digestParam.toLowerCase();
    if (!DIGEST_HEX_RE.test(clean)) {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidKey, 'Invalid 64-hex digest.');
    }
    const account = typeof body['account'] === 'string' ? body['account'].trim() : '';
    if (account.length === 0) {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, 'account pubkey is required.', {
        param: 'account',
      });
    }
    const txDriver = getChainFamilyByTxRequestChannel('solana');
    const payment = await this.runtime.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: Buffer.from(clean, 'hex') });
    if (
      payment === null ||
      txDriver === undefined ||
      payment.family !== txDriver.family ||
      txDriver.buildTransactionRequest === undefined
    ) {
      throw new ApiDomainError(404, API_ERROR_CODES.notFound, 'Solana payment not found.');
    }

    const pool = this.runtime.getPool(payment.network);
    if (pool === undefined) {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Solana RPC unavailable for transaction request blockhash.',
        { retryAfterSeconds: 5 },
      );
    }

    return txDriver.buildTransactionRequest({
      payerAccount: account,
      network: payment.network,
      depositAddress: payment.depositAddress,
      asset: payment.asset,
      amount: payment.amount,
      digestBytes: payment.digest,
      pool,
    });
  }
}
