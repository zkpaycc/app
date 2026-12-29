import { Body, Controller, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags, ApiWebhook } from '@nestjs/swagger';
import {
  DestinationChangedWebhookEnvelopeDto,
  PaymentWebhookEnvelopeDto,
  WebhookPingEnvelopeDto,
} from './webhooks.dto.js';

/** Only for the document. The api never imports this, because Nest would serve the methods as routes. */
@ApiTags('Webhooks')
@Controller('__webhooks_docs_only__')
export class WebhooksDocsController {
  @ApiWebhook('payment.seen')
  @Post('payment.seen')
  @ApiOperation({
    summary:
      'A transfer was detected but is not confirmed yet (once per payment on single payments, once per transfer on channels)',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentSeen(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.dropped')
  @Post('payment.dropped')
  @ApiOperation({ summary: 'A previously detected transfer was dropped by a reorg before confirmation' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentDropped(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.partial')
  @Post('payment.partial')
  @ApiOperation({
    summary: 'A confirmed transfer left the payment short',
    description:
      'While the total is below the minimum for the coin, this event is not sent and `amount_status` is `below_minimum`',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentPartial(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.confirmed')
  @Post('payment.confirmed')
  @ApiOperation({
    summary: 'The payment is paid and confirmed. A payment that can be paid many times sends one for each confirmed transfer',
    description:
      'What confirmed means depends on the network. On Base, a confirmed transfer is final about 20 minutes later: https://docs.zkpay.cc/glossary',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentConfirmed(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.overpaid')
  @Post('payment.overpaid')
  @ApiOperation({ summary: 'More than the asked amount arrived' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentOverpaid(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.forwarded')
  @Post('payment.forwarded')
  @ApiOperation({ summary: 'The money reached your destination' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentForwarded(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.deferred')
  @Post('payment.deferred')
  @ApiOperation({ summary: 'The money could not be forwarded. It is still at the payment address' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentDeferred(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.wrong_network')
  @Post('payment.wrong_network')
  @ApiOperation({ summary: 'The money arrived on another network of the same family' })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentWrongNetwork(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.wrong_asset')
  @Post('payment.wrong_asset')
  @ApiOperation({
    summary: 'Another coin from the registry arrived. A token that the registry does not list sends no event',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  paymentWrongAsset(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('destination.changed')
  @Post('destination.changed')
  @ApiOperation({ summary: 'The owner wallet added, changed or retired a destination. It applies immediately' })
  @ApiBody({ type: DestinationChangedWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  destinationChanged(@Body() _body: DestinationChangedWebhookEnvelopeDto): void {}

  @ApiWebhook('webhook.ping')
  @Post('webhook.ping')
  @ApiOperation({ summary: 'Endpoint verification, or a test ping from the dashboard' })
  @ApiBody({ type: WebhookPingEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Webhook acknowledged' })
  webhookPing(@Body() _body: WebhookPingEnvelopeDto): void {}
}
