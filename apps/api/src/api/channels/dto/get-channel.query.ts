import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsEthereumAddress,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export enum OrderDirection {
  Asc = 'ASC',
  Desc = 'DESC',
}

export class ChannelOrderQuery {
  @ApiPropertyOptional({
    name: 'order[direction]',
    enum: OrderDirection,
    default: OrderDirection.Desc,
  })
  @IsOptional()
  @IsEnum(OrderDirection)
  direction = OrderDirection.Desc;
}

export class GetChannelQuery {
  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page = 1;

  @ApiPropertyOptional({ type: Number })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  @Type(() => Number)
  limit = 10;

  @IsOptional()
  @IsEthereumAddress()
  creatorAddress?: string;

  @IsOptional()
  @IsEthereumAddress()
  contractAddress?: string;

  @ApiPropertyOptional({
    description: `The recipient address where funds will be settled. This is typically the merchant's wallet address.`,
    example: '0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00',
  })
  @IsOptional()
  @IsEthereumAddress()
  targetAddress?: string;

  @ApiPropertyOptional({
    description: `Order results based on creation date.`,
    example: 'DESC',
  })
  @ValidateNested()
  @Type(() => ChannelOrderQuery)
  order?: ChannelOrderQuery;
}
