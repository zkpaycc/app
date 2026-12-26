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
import {
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '#openapi-decorators';
import {
  decideOwnerPayment,
  findPayment,
  getOwnerPaymentByDigest,
  listOwnerPayments,
  type OwnerScope,
} from '@app/db';
import type { Response } from 'express';
import { z } from 'zod';
import {
  ApiNeedsAccount,
  CurrentScope,
  OptionalAuth,
  Owner,
  Scopes,
  tryGetOwnerScope,
} from '../auth/decorators.js';
import type { ZkpayRequest } from '../common/http.types.js';
import { notFound } from '../common/refusals.js';
import { PaymentListResponseDto, PaymentResponseDto } from '../openapi/payments.dto.js';
import { createPayment } from '../payments/create.js';
import { toPaymentFilter } from '../payments/filter.js';
import { idempotencyKeyOf } from '../payments/idempotency-key.js';
import { digestOfPaymentId } from '../payments/payment-id.js';
import { registrantOf } from '../payments/registrant.js';
import { showPayment, showPayments } from '../payments/show.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { createPaymentBody, type PaymentRequest } from '../schemas/create-payment.js';
import { decisionBody, listPaymentsQuery, paymentCursor } from '../schemas/payments.js';

@ApiTags('Payments')
@Controller('v2/payments')
export class PaymentsController {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  @OptionalAuth('payments:write')
  @ApiNeedsAccount()
  @Post()
  @ApiOperation({ summary: 'Create a payment from plain terms, or register an id you created yourself' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Any text of your own, for example the order number. For 24 hours the same key gives you the same payment, so a request that broke off can be sent again',
  })
  @ApiBody({
    schema: { $ref: getSchemaPath('RegisterPaymentRequestDto') },
    examples: {
      terms: {
        summary: '10 test USDC on Base Sepolia, paid to your wallet',
        description:
          'It works as it is without a token. With an API key or a sign-in, `destination` has to be a wallet you signed for in the dashboard, or leave it out',
        value: {
          network: 'base-sepolia',
          asset: 'USDC',
          amount: '10000000',
          destination: '0x1111111111111111111111111111111111111111',
        } satisfies z.input<typeof createPaymentBody>,
      },
    },
  })
  @ApiResponse({ status: 201, type: PaymentResponseDto, description: 'The payment is new' })
  @ApiResponse({
    status: 200,
    type: PaymentResponseDto,
    description: 'The payment exists already, and nothing about it changed',
    headers: {
      'Idempotent-Replayed': {
        description: '`true` when the Idempotency-Key led to the payment',
        schema: { type: 'string' },
      },
    },
  })
  async createPayment(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Body({ schema: createPaymentBody }) request: PaymentRequest,
  ): Promise<PaymentResponseDto> {
    const registrant = registrantOf(req);
    const key = idempotencyKeyOf(req, this.runtime.redis);
    const { payment, outcome, warnings } = await createPayment(
      request,
      registrant,
      key,
      this.runtime,
    );
    res.status(outcome === 'created' ? 201 : 200);
    if (outcome === 'replayed') res.setHeader('Idempotent-Replayed', 'true');
    const isOwner = registrant.scope !== null;
    return { ...(await showPayment(payment, { isOwner }, this.runtime)), warnings };
  }

  @Owner('owner', 'staff')
  @Scopes('payments:read')
  @Get()
  @ApiOperation({ summary: 'List your payments. An API key sees only its own mode, live or test' })
  @ApiResponse({ status: 200, type: PaymentListResponseDto })
  async listPayments(
    @CurrentScope() scope: OwnerScope,
    @Query({ schema: listPaymentsQuery }) query: z.output<typeof listPaymentsQuery>,
  ): Promise<PaymentListResponseDto> {
    const { rows, next } = await listOwnerPayments(
      this.runtime.dataSource.manager,
      scope,
      toPaymentFilter(query, scope, this.runtime),
      { limit: query.limit, after: query.cursor },
    );
    return {
      data: await showPayments(rows, { isOwner: true }, this.runtime),
      next_cursor: next === null ? null : z.encode(paymentCursor, next),
    };
  }

  @OptionalAuth('payments:read')
  @Get(':id')
  @ApiOperation({ summary: 'Read a payment by its id' })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: 'The ETag of the answer you have. If nothing changed since, you get a 304 without a body',
  })
  @ApiResponse({ status: 200, type: PaymentResponseDto })
  @ApiResponse({ status: 304, description: 'Nothing changed since the answer with this ETag' })
  async getPayment(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
  ): Promise<PaymentResponseDto> {
    const { manager } = this.runtime.dataSource;
    const digest = digestOfPaymentId(id);
    const scope = tryGetOwnerScope(req);
    const owned = scope === null ? null : await getOwnerPaymentByDigest(manager, scope, digest);
    const payment = owned ?? (await findPayment(manager, digest));
    if (payment === null) throw notFound('Payment');
    res.setHeader('cache-control', owned === null ? 'no-cache' : 'private, no-store');
    return showPayment(payment, { isOwner: owned !== null }, this.runtime);
  }

  @Owner('owner', 'staff')
  @Scopes('payments:write')
  @Post(':id/resolution')
  @HttpCode(200)
  @ApiOperation({ summary: 'Note how you closed a payment by hand: marked as paid, refunded or ignored' })
  @ApiResponse({ status: 200, type: PaymentResponseDto })
  async setResolution(
    @CurrentScope() scope: OwnerScope,
    @Param('id') id: string,
    @Body({ schema: decisionBody }) decision: z.output<typeof decisionBody>,
  ): Promise<PaymentResponseDto> {
    const payment = await decideOwnerPayment(
      this.runtime.dataSource.manager,
      scope,
      digestOfPaymentId(id),
      { resolution: decision.resolution, refundTxHash: decision.refund_tx_hash ?? null },
    );
    if (payment === null) throw notFound('Payment');
    return showPayment(payment, { isOwner: true }, this.runtime);
  }
}
