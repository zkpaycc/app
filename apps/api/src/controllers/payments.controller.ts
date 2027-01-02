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
  ApiParam,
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
import { DESTINATION_WALLET, PAYMENT, PAYMENT_OWNER } from '../openapi/examples.dto.js';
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
  @ApiOperation({
    summary: 'Create a payment',
    description:
      'Send plain terms and zkpay creates the id, or send an `id` you created yourself. The terms are the `network`, the `asset` and the `amount` you want to be paid. The answer holds the payment address and a `checkout_url` for your customer. Without a token, send your wallet as `destination` too.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Any text of your own, such as an order number: 1 to 255 ASCII characters. For 24 hours, the same key with the same body returns the same payment, so you can send a request again if it broke off. With another body it fails with `idempotency_conflict`.',
    schema: { type: 'string', example: PAYMENT_OWNER.reference_id },
  })
  @ApiBody({
    schema: { $ref: getSchemaPath('RegisterPaymentRequestDto') },
    examples: {
      terms: {
        summary: '10 test USDC on Base Sepolia, paid to your wallet',
        description:
          'Works as it is without a token. With an API key or a sign-in, leave `destination` out: your account always uses its active destination from the dashboard.',
        value: {
          network: 'base-sepolia',
          asset: 'USDC',
          amount: '10000000',
          destination: DESTINATION_WALLET,
        } satisfies z.input<typeof createPaymentBody>,
      },
    },
  })
  @ApiResponse({ status: 201, type: PaymentResponseDto, description: 'The payment is new.' })
  @ApiResponse({
    status: 200,
    type: PaymentResponseDto,
    description: 'The payment existed already, and nothing about it changed.',
    headers: {
      'Idempotent-Replayed': {
        description: '`true` if the `Idempotency-Key` led to the payment.',
        schema: { type: 'string', example: 'true' },
      },
    },
  })
  async createPayment(
    @Req() req: ZkpayRequest,
    @Res({ passthrough: true }) res: Response,
    @Body({ schema: createPaymentBody }) request: PaymentRequest,
  ): Promise<PaymentResponseDto> {
    const registrant = registrantOf(req);
    const key = idempotencyKeyOf(req, request, this.runtime.redis);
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
  @ApiOperation({
    summary: 'List payments',
    description:
      'Returns your payments, newest first. A payment has to match every filter you send. An API key only reads its own mode, test or live.',
  })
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
  @ApiOperation({
    summary: 'Get a payment',
    description:
      'Returns the payment and what has arrived for it so far. Anyone who has the id can read it, but only your own account gets the `owner` part.',
  })
  @ApiParam({
    name: 'id',
    description: 'The payment id, which starts with `zkpay1`.',
    schema: { type: 'string', example: PAYMENT.id },
  })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: 'The `ETag` of the answer you have. If nothing changed since, you get a 304 without a body.',
    schema: { type: 'string', example: 'W/"8e6-DM3PHmZOzPpkzXNg8/IBVH7sjYM"' },
  })
  @ApiResponse({ status: 200, type: PaymentResponseDto })
  @ApiResponse({ status: 304, description: 'Nothing changed since the answer with this `ETag`.' })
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
  @ApiOperation({
    summary: 'Resolve a payment',
    description:
      'Closes a payment by hand: `marked_paid` or `ignored` notes how you dealt with it yourself. It is only a note: it moves no money, sends no event and does not change `status`. The `exception` filter leaves the payment out from then on.',
  })
  @ApiParam({
    name: 'id',
    description: 'The payment id, which starts with `zkpay1`.',
    schema: { type: 'string', example: PAYMENT.id },
  })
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
      { resolution: decision.resolution },
    );
    if (payment === null) throw notFound('Payment');
    return showPayment(payment, { isOwner: true }, this.runtime);
  }
}
