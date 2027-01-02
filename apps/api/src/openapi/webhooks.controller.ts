import { Body, Controller, Post } from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOperation, ApiResponse, ApiTags, ApiWebhook } from '@nestjs/swagger';
import { EVENT, PING } from './examples.dto.js';
import {
  DestinationChangedWebhookEnvelopeDto,
  PaymentWebhookEnvelopeDto,
  WebhookPingEnvelopeDto,
} from './webhooks.dto.js';

const TAKEN =
  'Any 2xx answer within 5 seconds tells zkpay that you have the event. Otherwise it tries up to 20 times over about 7.6 hours.';

/** Only for the document. The api never imports this, because Nest would serve the methods as routes. */
@ApiTags('Webhooks')
@ApiHeader({
  name: 'webhook-id',
  required: true,
  description: 'The id of the event, matching `id` in the body.',
  schema: { type: 'string', example: EVENT.id },
})
@ApiHeader({
  name: 'webhook-timestamp',
  required: true,
  description: 'Unix timestamp in seconds when this delivery attempt was signed.',
  schema: { type: 'string', example: '1798644298' },
})
@ApiHeader({
  name: 'webhook-signature',
  required: true,
  description: 'EIP-712 operator signature covering `webhook-id`, `webhook-timestamp`, and the raw body.',
  schema: { type: 'string', example: `v1=${EVENT.signer_address}:0x...` },
})
@ApiHeader({
  name: 'user-agent',
  required: true,
  description: 'Identifies zkpay as the webhook sender.',
  schema: { type: 'string', example: `zkpay-webhooks/2 (+${PING.id})` },
})
@Controller('__webhooks_docs_only__')
export class WebhooksDocsController {
  @ApiWebhook('payment.seen')
  @Post('payment.seen')
  @ApiOperation({
    summary: 'A transfer was detected but is not confirmed yet',
    description:
      'Money is on the network but not confirmed, so do not deliver anything yet. A one-time payment sends this once, a payment channel for each transfer. `data.transfer` is the transfer.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentSeen(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.dropped')
  @Post('payment.dropped')
  @ApiOperation({
    summary: 'A detected transfer was undone before it was confirmed',
    description:
      'The network undid a transfer before it was confirmed, so it no longer counts. `data.transfer` is the transfer.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentDropped(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.partial')
  @Post('payment.partial')
  @ApiOperation({
    summary: 'A confirmed transfer left the payment short',
    description:
      'More money has to arrive before the payment is paid. This event is not sent while the total is below the least that is forwarded automatically, and `amount_status` is `below_minimum` then.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentPartial(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.confirmed')
  @Post('payment.confirmed')
  @ApiOperation({
    summary: 'The payment is paid and confirmed',
    description:
      'A one-time payment sends this once, also if it was paid after `quote_expiry`: its `status` is `paid_late` then. A payment channel sends it for each confirmed transfer, and `data.transfer` is the one to credit. What confirmed means depends on the network. Ethereum waits for 6 blocks and Base waits for 100 blocks before confirming, and those transfers become final after L1 finality (about 13 to 19 minutes later); BNB Smart Chain, Solana and Sui wait for native finality. See https://docs.zkpay.cc/glossary.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentConfirmed(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.overpaid')
  @Post('payment.overpaid')
  @ApiOperation({
    summary: 'More than the asked amount was confirmed',
    description:
      'A one-time payment sends this once, when the confirmed total passes `amount`. `data.payment.received` has the total.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentOverpaid(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.forwarded')
  @Post('payment.forwarded')
  @ApiOperation({
    summary: 'Money reached your destination',
    description:
      'The contract forwarded money from the payment address to your wallet. `data.settlement` has the transaction, what you got and the fee. A payment can be forwarded more than once.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentForwarded(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.deferred')
  @Post('payment.deferred')
  @ApiOperation({
    summary: 'Your destination refused the money',
    description:
      'The money could not be forwarded and is still at the payment address. `data.settlement` has the transaction.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentDeferred(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.wrong_network')
  @Post('payment.wrong_network')
  @ApiOperation({
    summary: 'Money arrived on another network',
    description:
      'The money is at the same address on another network of the same family, and does not count towards the amount. `data.transfer` is the transfer.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentWrongNetwork(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('payment.wrong_asset')
  @Post('payment.wrong_asset')
  @ApiOperation({
    summary: 'Money arrived in another asset',
    description:
      'The money does not count towards the amount. `data.transfer` is the transfer. A token that zkpay does not list sends no event.',
  })
  @ApiBody({ type: PaymentWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  paymentWrongAsset(@Body() _body: PaymentWebhookEnvelopeDto): void {}

  @ApiWebhook('destination.changed')
  @Post('destination.changed')
  @ApiOperation({
    summary: 'A destination was added, replaced or retired',
    description:
      'The owner wallet signed the change, and it took effect immediately. If you did not expect it, check your destinations at once.',
  })
  @ApiBody({ type: DestinationChangedWebhookEnvelopeDto })
  @ApiResponse({ status: 204, description: TAKEN })
  destinationChanged(@Body() _body: DestinationChangedWebhookEnvelopeDto): void {}

  @ApiWebhook('webhook.ping')
  @Post('webhook.ping')
  @ApiOperation({
    summary: 'zkpay tests your endpoint',
    description:
      'zkpay sends this when you add an endpoint, change its URL or ask for a test ping. Any 2xx answer passes. It is sent only once.',
  })
  @ApiBody({ type: WebhookPingEnvelopeDto })
  @ApiResponse({ status: 204, description: 'Any 2xx answer within 5 seconds passes the test.' })
  webhookPing(@Body() _body: WebhookPingEnvelopeDto): void {}
}
