import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEthereumAddress,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';

export class GetChannelQuery {
  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  limit = 10;

  @IsOptional()
  @IsEthereumAddress()
  creatorAddress?: string;

  @IsOptional()
  @IsEthereumAddress()
  contractAddress?: string;

  @ApiProperty({
    description: `The recipient address where funds will be settled. This is typically the merchant's wallet address.`,
    example: '0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00',
  })
  @IsOptional()
  @IsEthereumAddress()
  targetAddress?: string;
}
