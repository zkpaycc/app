import { ApiProperty, ApiPropertyOptional } from '#openapi-decorators';
import {
  ACCOUNT,
  SIGNED_CHANGE,
  SIGNED_IN_ACCOUNT,
  SIGN_IN,
  SOLANA_SIGN_IN,
} from './examples.dto.js';

export class SignInInputDto {
  @ApiProperty({
    example: SOLANA_SIGN_IN.domain,
    description: 'The host of the site that the wallet signs in to.',
  })
  domain!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.address,
    description: 'The address of the wallet that signs in.',
  })
  address!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.statement,
    description: 'The sentence that the wallet shows.',
  })
  statement!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.uri,
    description: 'The origin of the site that the wallet signs in to.',
  })
  uri!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.version,
    description: 'The version of the message format. Always `1`.',
  })
  version!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.chainId,
    description: 'The Solana cluster: `mainnet` or `devnet`.',
  })
  chainId!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.nonce,
    description: 'The same value as `nonce` in the answer.',
  })
  nonce!: string;

  @ApiProperty({
    example: SOLANA_SIGN_IN.issuedAt,
    description: 'When the nonce was created, in UTC.',
  })
  issuedAt!: string;
}

export class SignInNonceDto {
  @ApiProperty({
    example: SIGN_IN.nonce,
    description: 'The nonce to sign. It works once, within 5 minutes.',
  })
  nonce!: string;

  @ApiProperty({
    example: SIGN_IN.nonce_expires_at,
    description: 'When the nonce stops working, in UTC.',
  })
  expires_at!: string;

  @ApiPropertyOptional({
    type: SignInInputDto,
    description: 'Only for `solana`: the fields of the message that the wallet signs.',
  })
  input?: SignInInputDto;

  @ApiPropertyOptional({
    example: SIGN_IN.sui_text,
    description: 'Only for `sui`: the exact text that the wallet signs.',
  })
  text?: string;
}

export class SessionMerchantDto {
  @ApiProperty({
    example: ACCOUNT.id,
    description: 'The id of the account.',
  })
  id!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: ACCOUNT.display_name,
    description: 'The name of the business, or `null` if the account has none.',
  })
  display_name!: string | null;

  @ApiProperty({ example: 'owner', description: 'What the wallet may do: `owner` or `staff`.' })
  role!: string;
}

export class SessionDto {
  @ApiProperty({
    example: SIGN_IN.token,
    description:
      'The session token. Send it as `Authorization: Bearer <token>`, and only from the site that the wallet signed in to.',
  })
  token!: string;

  @ApiProperty({ example: 'Bearer', description: 'Always `Bearer`.' })
  token_type!: string;

  @ApiProperty({
    example: SIGN_IN.token_expires_at,
    description: 'When the token stops working, in UTC.',
  })
  expires_at!: string;

  @ApiProperty({
    example: SIGNED_IN_ACCOUNT,
    description: 'The wallet that signed in, as a CAIP-10 account id.',
  })
  account!: string;

  @ApiProperty({
    type: SessionMerchantDto,
    nullable: true,
    description:
      'The account that the wallet belongs to. `null` if there is none yet, and then `POST /v2/merchants` creates one.',
  })
  merchant!: SessionMerchantDto | null;
}

export class ActionChallengeDto {
  @ApiProperty({
    example: SIGNED_CHANGE.nonce,
    description: 'Send it with the change, as `action_nonce`. It works once, within 5 minutes.',
  })
  nonce!: string;

  @ApiProperty({
    example: SIGNED_CHANGE.text,
    description: 'The exact text that the owner wallet signs.',
  })
  text!: string;

  @ApiProperty({
    example: SIGNED_CHANGE.expires_at,
    description: 'When the nonce stops working, in UTC.',
  })
  expires_at!: string;
}
