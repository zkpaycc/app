import { IsNotEmpty } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateChannelResponse {
  @ApiProperty({
    description: `A unique identifier for the payment channel.  
    This ID can be used to retrieve payment channel details via the relevant API endpoint.`,
    example: '111114FzkJ37568tQw',
  })
  @IsNotEmpty()
  id: string;

  @ApiProperty({
    description: `The URL where users can complete the payment.  
    This link should be presented to the payer for transaction processing.`,
    example: 'https://zkpay.cc/payments/111114FzkJ37568tQw',
  })
  @IsNotEmpty()
  url: string;
}
