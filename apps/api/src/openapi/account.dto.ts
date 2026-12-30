import { ApiProperty } from '#openapi-decorators';
import {
  ACCOUNT,
  API_KEY,
  CHECKOUT,
  DESTINATION,
  INVITE,
  PAYMENT,
  SIGNED_IN_ACCOUNT,
  STAFF_WALLET,
  TEAM_WALLET,
} from './examples.dto.js';

class OnePageDto {
  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Always `null`, because this list has one page.',
  })
  next_cursor!: string | null;
}

export class MerchantDto {
  @ApiProperty({
    example: ACCOUNT.id,
    description:
      'The id of your account. `webhook.ping` and `destination.changed` events carry it as `merchant_id`.',
  })
  id!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: ACCOUNT.display_name,
    description: 'The name of your business, or `null` if the account has none.',
  })
  display_name!: string | null;

  @ApiProperty({
    example: 'owner',
    description: 'What the wallet you signed in with may do: `owner` or `staff`.',
  })
  role!: string;

  @ApiProperty({
    example: SIGNED_IN_ACCOUNT,
    description: 'The wallet you signed in with, as a CAIP-10 account id.',
  })
  account!: string;

  @ApiProperty({
    example: ACCOUNT.owner_wallet,
    description:
      'The wallet that owns the account and signs its changes, as its family and address.',
  })
  owner_wallet!: string;

  @ApiProperty({
    example: ACCOUNT.created_at,
    description: 'When the account was created, in UTC.',
  })
  created_at!: string;
}

export class MerchantSettingsDto {
  @ApiProperty({
    example: PAYMENT.tolerance_bps,
    description:
      'How much less than the asked amount still counts as paid, in basis points: 100 is 1%.',
  })
  tolerance_bps!: number;

  @ApiProperty({
    enum: ['off', 'stablecoins_up_to', 'always'],
    example: 'stablecoins_up_to',
    description:
      'Which new one-time payments let the payer return to your website before the transfer is confirmed. `off`: none. `stablecoins_up_to`: those in USDC or USDT up to `fast_return_max_usd_cents`. `always`: all of them. `return_on` on a payment takes precedence.',
  })
  fast_return_mode!: 'off' | 'stablecoins_up_to' | 'always';

  @ApiProperty({
    example: 5000,
    description:
      'The largest USDC or USDT amount that `stablecoins_up_to` covers, in US cents: 5000 is $50.00.',
  })
  fast_return_max_usd_cents!: number;

  @ApiProperty({
    example: CHECKOUT.auto_redirect_seconds,
    description:
      'How many seconds the checkout page waits before it sends the payer to `redirect_url`, from 0 to 60. 0 turns the automatic redirect off.',
  })
  auto_redirect_seconds!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: PAYMENT.redirect_url,
    description: 'The `redirect_url` of new payments that come without one, or `null`.',
  })
  default_redirect_url!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: CHECKOUT.cancel_url,
    description: 'The `cancel_url` of new payments that come without one, or `null`.',
  })
  default_cancel_url!: string | null;
}

export class CreatedApiKeyDto {
  @ApiProperty({
    example: API_KEY.id,
    description: 'The id of the key, which `DELETE /v2/api-keys/{id}` takes.',
  })
  id!: string;

  @ApiProperty({ example: API_KEY.name, description: 'The name you gave the key.' })
  name!: string;

  @ApiProperty({
    example: API_KEY.key,
    description:
      'The whole key. It is shown only in this answer, so store it now and keep it secret.',
  })
  key!: string;

  @ApiProperty({
    example: API_KEY.prefix,
    description:
      'The part of the key after `zk_live_` or `zk_test_`. It tells your keys apart and is not secret.',
  })
  prefix!: string;

  @ApiProperty({
    type: [String],
    example: API_KEY.scopes,
    description: 'What the key may do: `payments:read`, `payments:write` or both.',
  })
  scopes!: string[];

  @ApiProperty({
    example: true,
    description: '`true` if the key works with testnets, `false` if it works with mainnets.',
  })
  test_mode!: boolean;

  @ApiProperty({ example: API_KEY.created_at, description: 'When the key was created, in UTC.' })
  created_at!: string;
}

export class ApiKeyDto {
  @ApiProperty({
    example: API_KEY.id,
    description: 'The id of the key, which `DELETE /v2/api-keys/{id}` takes.',
  })
  id!: string;

  @ApiProperty({ example: API_KEY.name, description: 'The name you gave the key.' })
  name!: string;

  @ApiProperty({
    example: API_KEY.prefix,
    description:
      'The part of the key after `zk_live_` or `zk_test_`. It tells your keys apart and is not secret.',
  })
  prefix!: string;

  @ApiProperty({
    type: [String],
    example: API_KEY.scopes,
    description: 'What the key may do: `payments:read`, `payments:write` or both.',
  })
  scopes!: string[];

  @ApiProperty({
    example: true,
    description: '`true` if the key works with testnets, `false` if it works with mainnets.',
  })
  test_mode!: boolean;

  @ApiProperty({ example: API_KEY.created_at, description: 'When the key was created, in UTC.' })
  created_at!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: API_KEY.last_used_at,
    description:
      'When the key was last used, in UTC. It is updated at most once a minute, and `null` if the key was never used.',
  })
  last_used_at!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'When you revoked the key, in UTC. `null` while the key works.',
  })
  revoked_at!: string | null;
}

export class ApiKeyListDto extends OnePageDto {
  @ApiProperty({
    type: [ApiKeyDto],
    description: 'Your API keys, newest first, including revoked ones.',
  })
  data!: ApiKeyDto[];
}

export class OnboardedDestinationDto {
  @ApiProperty({ example: DESTINATION.id, description: 'The id of the destination.' })
  id!: string;

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({
    example: DESTINATION.network,
    description: 'The network that this destination receives payments on, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: DESTINATION.livemode,
    description: '`true` for a mainnet destination, `false` for a testnet destination.',
  })
  livemode!: boolean;

  @ApiProperty({
    example: DESTINATION.destination,
    description: 'Your wallet for this network, as a CAIP-10 account id.',
  })
  destination!: string;

  @ApiProperty({ example: 'active', description: 'Always `active`, so new payments can go to it.' })
  status!: string;
}

export class OnboardingDto {
  @ApiProperty({
    type: [OnboardedDestinationDto],
    description: 'The destinations you added, in the order you sent them.',
  })
  destinations!: OnboardedDestinationDto[];

  @ApiProperty({
    type: [CreatedApiKeyDto],
    description:
      'One test key and one live key, both with every scope. Empty if you did not ask for them.',
  })
  api_keys!: CreatedApiKeyDto[];
}

export class TeamWalletDto {
  @ApiProperty({
    example: TEAM_WALLET.id,
    description:
      'The id of the wallet in your team, which `DELETE /v2/merchants/me/wallets/{id}` takes.',
  })
  id!: string;

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({ example: STAFF_WALLET, description: 'The address of the wallet.' })
  address!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'The one network that a contract wallet can sign in on, as a CAIP-2 id. `null` for any other wallet.',
  })
  verified_chain!: string | null;

  @ApiProperty({ example: 'staff', description: 'What the wallet may do: `owner` or `staff`.' })
  role!: string;

  @ApiProperty({
    example: TEAM_WALLET.added_at,
    description: 'When the wallet joined the account, in UTC.',
  })
  added_at!: string;
}

export class TeamWalletListDto extends OnePageDto {
  @ApiProperty({
    type: [TeamWalletDto],
    description: 'The wallets of your account, oldest first, including the owner wallet.',
  })
  data!: TeamWalletDto[];
}

export class WalletInviteDto {
  @ApiProperty({ example: INVITE.id, description: 'The id of the invite.' })
  id!: string;

  @ApiProperty({
    example: 'eip155',
    description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  })
  family!: string;

  @ApiProperty({ example: STAFF_WALLET, description: 'The address of the wallet you invited.' })
  address!: string;

  @ApiProperty({
    example: 'staff',
    description: 'What the wallet may do once it has joined. Always `staff`.',
  })
  role!: string;

  @ApiProperty({
    example: INVITE.accept_url,
    description:
      'The page where the invited wallet accepts. Send this link to the person who owns the wallet.',
  })
  accept_url!: string;

  @ApiProperty({
    example: INVITE.expires_at,
    description: 'When the invite stops working, in UTC. That is 24 hours after you created it.',
  })
  expires_at!: string;
}

export class CreatedWalletInviteDto {
  @ApiProperty({ type: WalletInviteDto })
  invite!: WalletInviteDto;
}

export class InvitingMerchantDto {
  @ApiProperty({
    example: ACCOUNT.id,
    description: 'The id of the account that invites the wallet.',
  })
  id!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: ACCOUNT.display_name,
    description: 'The name of its business, or `null` if the account has none.',
  })
  display_name!: string | null;
}

export class ReceivedWalletInviteDto {
  @ApiProperty({ example: INVITE.id, description: 'The id of the invite.' })
  id!: string;

  @ApiProperty({ type: InvitingMerchantDto })
  merchant!: InvitingMerchantDto;

  @ApiProperty({
    example: 'staff',
    description: 'What the wallet may do once it has joined. Always `staff`.',
  })
  role!: string;

  @ApiProperty({
    example: INVITE.text,
    description: 'The exact text that the invited wallet signs to accept.',
  })
  text!: string;

  @ApiProperty({
    example: INVITE.expires_at,
    description: 'When the invite stops working, in UTC.',
  })
  expires_at!: string;
}
