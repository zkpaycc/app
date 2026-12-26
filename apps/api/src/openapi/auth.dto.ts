import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';

const TIME_EXAMPLE = '2026-12-18T14:05:00Z';

export class SignInInputDto {
  @ApiProperty({ example: 'app.example.com' })
  domain!: string;

  @ApiProperty()
  address!: string;

  @ApiProperty({ example: 'Sign in to zkpay.' })
  statement!: string;

  @ApiProperty({ example: 'https://app.example.com' })
  uri!: string;

  @ApiProperty({ example: '1' })
  version!: string;

  @ApiProperty({ example: 'mainnet' })
  chainId!: string;

  @ApiProperty()
  nonce!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  issuedAt!: string;
}

export class SignInNonceDto {
  @ApiProperty({ description: 'Works once, for 5 minutes' })
  nonce!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  expires_at!: string;

  @ApiPropertyOptional({ type: SignInInputDto, description: 'Only for solana: what to sign' })
  input?: SignInInputDto;

  @ApiPropertyOptional({ description: 'Only for sui: the text to sign' })
  text?: string;
}

export class SessionMerchantDto {
  @ApiProperty({ example: '7f3c2a9e-1b4d-4c8a-9e2f-5d6b7a8c9d0e' })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Acme Ltd' })
  display_name!: string | null;

  @ApiProperty({ example: 'owner' })
  role!: string;
}

export class SessionDto {
  @ApiProperty({ description: 'Send it as `Authorization: Bearer <token>`' })
  token!: string;

  @ApiProperty({ example: 'Bearer' })
  token_type!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  expires_at!: string;

  @ApiProperty({ example: 'eip155:8453:0x52908400098527886e0f7030069857d2e4169ee7' })
  account!: string;

  @ApiProperty({
    type: SessionMerchantDto,
    nullable: true,
    description: 'The account that this wallet works for, or null if it has none yet',
  })
  merchant!: SessionMerchantDto | null;
}

export class ActionChallengeDto {
  @ApiProperty({ description: 'Works once, for 5 minutes' })
  nonce!: string;

  @ApiProperty({ description: 'The text that the owner wallet has to sign' })
  text!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  expires_at!: string;
}
