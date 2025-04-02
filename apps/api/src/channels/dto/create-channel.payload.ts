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
    description: `Base64 encode of the "CreateChannelPayload" and one extra **required** property: expiredAt.`,
    example:
      'eyJjaGFpbklkIjoxMTE1NTExMSwidGFyZ2V0QWRkcmVzcyI6IjB4ZWY1MmE4ZWVjZjBjMWIzNjNkZGE3ZDhjMDllMTg4Y2QyY2E5NDEwNCIsImFtb3VudCI6IjEwMDAwMDAwIiwidG9rZW5BZGRyZXNzIjoiMHgxZDJjNDhiZmQwZjlkZDFmMTljZWU0NzU2MmIzZTgzZTM5N2IxMTlmIiwid2ViaG9va1VybCI6Imh0dHBzOi8vZmVhcmxlc3Mtd2FybWluZy5uYW1lIiwicmVkaXJlY3RVcmwiOiJodHRwczovL21lcmNoYW50LmNvbS9wYXltZW50L1pLUEFZLUlELVBMQUNFSE9MREVSL3N1Y2Nlc3MiLCJleHBpcmVkQXQiOjE3NDM1OTcwNzc4MDR9',
  })
  @IsNotEmpty()
  @IsString()
  payload: string;

  @ApiProperty({
    description: `Signature of the payload where signature = ethers.signMessage(payload).`,
    example:
      '0x68175677cd23599745cc1b1a95e85bbd8e2cecfddb7b42706e0c08f505cfaf431ffce8c4b5b49166ad06ccc5f945f010f3aff8b22fa041805e2a3bf9dac741041c',
  })
  @IsNotEmpty()
  @IsString()
  signature: string;
}
