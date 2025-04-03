import {
  Contains,
  IsNotEmpty,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { placeholderIdOnURL } from '../constants';

export class CreateChannelPayload {
  @IsOptional()
  requester?: string;

  @ApiProperty({
    description: `The blockchain network identifier (chain ID) on which the payment channel will be created.  
    Refer to: [Chainlist](https://chainlist.org) for a list of supported chain IDs.`,
    example: 11155111,
  })
  @IsNotEmpty()
  chainId: number;

  @ApiProperty({
    description: `The recipient address where funds will be settled. This is typically the merchant's wallet address.`,
    example: '0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00',
  })
  @IsNotEmpty()
  @IsString()
  targetAddress: string;

  @ApiProperty({
    description: `The payment amount in the smallest unit of the specified currency.  
    For example:  
    - 1 USDT = 1,000,000 (6 decimal places)  
    - 1 ETH = 1,000,000,000,000,000,000 (18 decimal places)`,
    example: '100000000000000000',
  })
  @IsNotEmpty()
  @IsNumberString({ no_symbols: true })
  amount: string;

  @ApiPropertyOptional({
    description: `The ERC-20 token contract address to be used for payments.  
    If omitted, the native blockchain token (e.g., ETH, BNB) will be used by default.`,
    example: null,
  })
  @IsOptional()
  @IsString()
  tokenAddress?: string;

  @ApiPropertyOptional({
    description: `Webhook URL to receive real-time notifications about payment channel activity.  
    **Important:** The webhook endpoint must be optimized for minimal response size,  
    with a **Content-Length** header close to 0 and a **Content-Type** header set to **application/json**.`,
    example: 'https://merchant.com/webhook',
  })
  @IsOptional()
  @IsUrl()
  webhookUrl?: string;

  @ApiPropertyOptional({
    description: `A URL to which users will be redirected after completing the payment.  
    **Note:** The placeholder **${placeholderIdOnURL}** in the URL will be dynamically replaced with the actual payment ID.`,
    example: `https://merchant.com/payment/${placeholderIdOnURL}/success`,
  })
  @IsOptional()
  @IsUrl()
  @Contains(placeholderIdOnURL, {
    message: `redirectUrl must contain "${placeholderIdOnURL}" for proper payment ID substitution`,
  })
  @ValidateIf((o) => o.redirectUrl !== undefined)
  redirectUrl?: string;

  @ApiPropertyOptional({
    description: `Custom metadata that can be attached to this payment channel.  
    - The special key **referenceId** (if provided) will be displayed on the payment page.  
    - **Note:** The metadata object will be flattened to the top level, so avoid using reserved properties (e.g., \`id\`, \`status\`, \`amount\`, etc.) at the top level to prevent unintended overrides.`,
    example: { referenceId: 'ORDER12345', customData: { userId: 9876 } },
  })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

export class SignedCreateChannelPayload {
  @ApiProperty({
    description: `base64({ payload: CreateChannelPayload, expiredAt: timestamp })`,
  })
  @IsNotEmpty()
  @IsString()
  payload: string;
}
