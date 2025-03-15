import {
  IsNotEmpty,
  IsNumberString,
  IsOptional,
  IsString,
  IsUrl,
} from 'class-validator';

export class CreateChannelPayload {
  @IsNotEmpty()
  chainId: number;

  @IsNotEmpty()
  @IsString()
  targetAddress: string;

  @IsOptional()
  @IsString()
  tokenAddress?: string;

  @IsOptional()
  @IsNumberString({ no_symbols: true })
  amount?: string;

  @IsOptional()
  @IsUrl()
  webhookUrl?: string;

  @IsOptional()
  @IsUrl()
  redirectUrl?: string;
}
