import { ApiProperty } from '#openapi-decorators';

const UUID_EXAMPLE = '7f3c2a9e-1b4d-4c8a-9e2f-5d6b7a8c9d0e';
const ADDRESS_EXAMPLE = '0x52908400098527886E0F7030069857D2E4169EE7';
const TIME_EXAMPLE = '2026-12-18T14:00:00Z';

class OnePageDto {
  @ApiProperty({ type: String, nullable: true, description: 'Always null, this list has one page' })
  next_cursor!: string | null;
}

export class MerchantDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Acme Ltd' })
  display_name!: string | null;

  @ApiProperty({ example: 'owner', description: 'What your wallet may do: `owner` or `staff`' })
  role!: string;

  @ApiProperty({
    example: `eip155:8453:${ADDRESS_EXAMPLE.toLowerCase()}`,
    description: 'The wallet you are signed in with, as a CAIP-10 id',
  })
  account!: string;

  @ApiProperty({
    example: `eip155:${ADDRESS_EXAMPLE}`,
    description: 'The wallet that signs every change, as its family and address',
  })
  owner_wallet!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  created_at!: string;
}

export class MerchantSettingsDto {
  @ApiProperty({
    example: 100,
    description: 'How far below the asked amount still counts as paid, in hundredths of a percent',
  })
  tolerance_bps!: number;

  @ApiProperty({
    enum: ['off', 'stablecoins_up_to', 'always'],
    example: 'stablecoins_up_to',
    description:
      'Whether checkout lets a payer return once a full transfer is detected on chain, before confirmation',
  })
  fast_return_mode!: 'off' | 'stablecoins_up_to' | 'always';

  @ApiProperty({
    example: 5000,
    description:
      'Maximum USDC or USDT amount in cents eligible for Fast Return when `fast_return_mode` is `stablecoins_up_to`',
  })
  fast_return_max_usd_cents!: number;

  @ApiProperty({
    example: 5,
    description: 'Seconds before checkout navigates back to `redirect_url`. 0 disables automatic redirect',
  })
  auto_redirect_seconds!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'https://shop.example/thanks',
    description: 'Default https return link applied to new payments',
  })
  default_redirect_url!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'https://shop.example/cart',
    description: 'Default https back link applied to new payments',
  })
  default_cancel_url!: string | null;
}

export class CreatedApiKeyDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'Shop server' })
  name!: string;

  @ApiProperty({
    example: 'zk_test_Ab3dE6gH_...',
    description: 'The whole key. Keep it now, because it is never shown again',
  })
  key!: string;

  @ApiProperty({ example: 'Ab3dE6gH' })
  prefix!: string;

  @ApiProperty({ type: [String], example: ['payments:read', 'payments:write'] })
  scopes!: string[];

  @ApiProperty({ example: true })
  test_mode!: boolean;

  @ApiProperty({ example: TIME_EXAMPLE })
  created_at!: string;
}

export class ApiKeyDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'Shop server' })
  name!: string;

  @ApiProperty({ example: 'Ab3dE6gH', description: 'The part of the key after `zk_live_` or `zk_test_`' })
  prefix!: string;

  @ApiProperty({ type: [String], example: ['payments:read', 'payments:write'] })
  scopes!: string[];

  @ApiProperty({ example: true })
  test_mode!: boolean;

  @ApiProperty({ example: TIME_EXAMPLE })
  created_at!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: TIME_EXAMPLE,
    description: 'Written at most once a minute',
  })
  last_used_at!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  revoked_at!: string | null;
}

export class ApiKeyListDto extends OnePageDto {
  @ApiProperty({ type: [ApiKeyDto], description: 'Newest first' })
  data!: ApiKeyDto[];
}

export class OnboardedDestinationDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({ example: `eip155:1:${ADDRESS_EXAMPLE}` })
  caip10!: string;

  @ApiProperty({ example: 'active' })
  status!: string;
}

export class OnboardingDto {
  @ApiProperty({ type: [OnboardedDestinationDto] })
  destinations!: OnboardedDestinationDto[];

  @ApiProperty({
    type: [CreatedApiKeyDto],
    description: 'One test key and one live key, or none if you did not ask for them',
  })
  api_keys!: CreatedApiKeyDto[];
}

export class TeamWalletDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({ example: ADDRESS_EXAMPLE })
  address!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'The one network that a contract wallet signs in on. Null for any other wallet',
  })
  verified_chain!: string | null;

  @ApiProperty({ example: 'staff' })
  role!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  added_at!: string;
}

export class TeamWalletListDto extends OnePageDto {
  @ApiProperty({ type: [TeamWalletDto], description: 'Oldest first' })
  data!: TeamWalletDto[];
}

export class WalletInviteDto {
  @ApiProperty({ example: 'mZ0b1kq8TzK5cQ4n2v7X9w' })
  id!: string;

  @ApiProperty({ example: 'eip155' })
  family!: string;

  @ApiProperty({ example: ADDRESS_EXAMPLE })
  address!: string;

  @ApiProperty({ example: 'staff' })
  role!: string;

  @ApiProperty({
    example: 'https://app.zkpay.cc/settings/team/accept?invite=mZ0b1kq8TzK5cQ4n2v7X9w',
    description: 'Send this to the person you invite',
  })
  accept_url!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  expires_at!: string;
}

export class CreatedWalletInviteDto {
  @ApiProperty({ type: WalletInviteDto })
  invite!: WalletInviteDto;
}

export class InvitingMerchantDto {
  @ApiProperty({ example: UUID_EXAMPLE })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Acme Ltd' })
  display_name!: string | null;
}

export class ReceivedWalletInviteDto {
  @ApiProperty({ example: 'mZ0b1kq8TzK5cQ4n2v7X9w' })
  id!: string;

  @ApiProperty({ type: InvitingMerchantDto })
  merchant!: InvitingMerchantDto;

  @ApiProperty({ example: 'staff' })
  role!: string;

  @ApiProperty({ description: 'The text to sign with the invited wallet' })
  text!: string;

  @ApiProperty({ example: TIME_EXAMPLE })
  expires_at!: string;
}
