import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ChannelPaymentStatus, Transaction } from '@zkpay/core';

export class ChannelResponse {
  @ApiProperty({
    description: `A unique identifier for the payment channel.`,
    example: '111114FzkJ37568tQw',
  })
  id: string;

  @ApiProperty({
    description: `The blockchain network identifier (chain ID) where the payment channel is deployed.`,
    example: 11155111,
  })
  chainId: number;

  @ApiProperty({
    description: `The recipient address where the funds will be settled.  
    Typically, this is the merchant's wallet address.`,
    example: '0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00',
  })
  targetAddress: string;

  @ApiPropertyOptional({
    description: `The smart contract address that directly receives user payments.  
    This address will be visible in the payment URL and is designed to only forward received funds exclusively to the **targetAddress**.`,
    example: '0xabcdefabcdefabcdefabcdefabcdefabcdef',
  })
  contractAddress: string;

  @ApiProperty({
    description: `The current status of the payment channel:  
    - **active**: Waiting for payment, no transactions have been detected yet.  
    - **partial**: A partial payment has been received, but the full requested amount has not yet been covered.  
    - **received**: The full payment amount has been received successfully.`,
    enum: ChannelPaymentStatus,
    example: ChannelPaymentStatus.Active,
  })
  status: ChannelPaymentStatus;

  @ApiProperty({
    description: `The payment amount in the smallest unit of the specified token.`,
    example: '100000000000000000',
  })
  amount: string;

  @ApiPropertyOptional({
    description: `The ERC-20 token contract address used for the payment.  
    If not provided, the native blockchain token (e.g., ETH, BNB) is used.`,
    example: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  })
  tokenAddress?: string;

  @ApiPropertyOptional({
    description: `The webhook URL that will receive real-time updates about channel activity.`,
    example: 'https://merchant.com/webhook',
  })
  webhookUrl?: string;

  @ApiPropertyOptional({
    description: `The URL where users will be redirected after completing the payment.`,
    example: 'https://merchant.com/payment/111114FzkJ37568tQw/success',
  })
  redirectUrl?: string;

  @ApiPropertyOptional({
    description: `The referenceId is treated as a special metadata key. If provided in the creation payload's metadata, it will appear as a top-level field in the response instead of being nested within metadata.`,
    example: 'ORDER-12345',
  })
  referenceId?: string;

  @ApiProperty({
    description: `A list of transactions related to this payment channel.  
    Each transaction includes details such as the block, hash, sender, recipient, amount, token, and timestamp.`,
    type: () => [Object],
  })
  transactions: Transaction[];

  @ApiProperty({
    description: `Payment channel creation time.`,
    example: '2025-03-03T03:03:00.000Z',
  })
  createdAt: string;

  @ApiPropertyOptional()
  metadata?: Record<string, unknown>;
}

export class ChannelListResponse {
  @ApiProperty({
    type: [ChannelResponse],
  })
  items: ChannelResponse[];
}
