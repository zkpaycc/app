import { Body, Controller, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags, ApiWebhook } from '@nestjs/swagger';
import {
  DestinationChangedWebhookEnvelopeDto,
  PaymentWebhookEnvelopeDto,
  WebhookPingEnvelopeDto,
} from './dto.js';

/**
 * Docs-ONLY controller declaring the OpenAPI 3.1.0 top-level `webhooks` section (`WH-01`, `API-07`).
 * NEVER imported by runtime `ApiModule` (because Nest mounts `@ApiWebhook` methods as HTTP routes).
 */
@ApiTags('Webhooks')
@Controller('__webhooks_docs_only__')
export class WebhooksDocsController {
  @ApiWebhook('payment.seen')
  @Post('payment.seen')
  @ApiOperation({ summary: 'First unconfirmed transfer detected at deposit' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentSeen(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.partial')
  @Post('payment.partial')
  @ApiOperation({ summary: 'Confirmed transfer leaves payment below expected lower bound' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentPartial(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.confirmed')
  @Post('payment.confirmed')
  @ApiOperation({ summary: 'Confirmed payment met expected amount (or reusable arrival confirmed)' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentConfirmed(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.overpaid')
  @Post('payment.overpaid')
  @ApiOperation({ summary: 'Confirmed total exceeds expected amount' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentOverpaid(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.forwarded')
  @Post('payment.forwarded')
  @ApiOperation({ summary: 'Finalized sweep merchant leg reached destination' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentForwarded(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.deferred')
  @Post('payment.deferred')
  @ApiOperation({ summary: 'Finalized sweep merchant leg deferred; funds remain safely at deposit' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentDeferred(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.wrong_network')
  @Post('payment.wrong_network')
  @ApiOperation({ summary: 'Confirmed transfer arrived on another network of the same family' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentWrongNetwork(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.wrong_asset')
  @Post('payment.wrong_asset')
  @ApiOperation({ summary: 'Confirmed transfer of another registry asset arrived at deposit' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentWrongAsset(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('destination.changed')
  @Post('destination.changed')
  @ApiOperation({ summary: 'Owner signed an immediate payout destination add, change, or retire (D-171)' })
  @ApiBody({ type: DestinationChangedWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  destinationChanged(@Body() _body: DestinationChangedWebhookEnvelopeDto): void {}

  @ApiWebhook('webhook.ping')
  @Post('webhook.ping')
  @ApiOperation({ summary: 'Endpoint verification or dashboard test ping signed and delivered by relay' })
  @ApiBody({ type: WebhookPingEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  webhookPing(@Body() _body: WebhookPingEnvelopeDto): void {}
}
