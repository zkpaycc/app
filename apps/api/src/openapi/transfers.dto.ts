import { PAYMENT_STATUSES } from '@app/domain';
import { ApiProperty } from '#openapi-decorators';
import { ApiOpenEnum } from './open-enum.js';

export class ReachedPaymentDto {
  @ApiProperty({ example: '7W301-Z651K' })
  ref!: string;

  @ApiOpenEnum(PAYMENT_STATUSES, { example: 'paid' })
  status!: string;

  @ApiProperty({ example: 'eip155:84532', description: 'Where the payment was asked for' })
  network!: string;
}

export class FoundTransferDto {
  @ApiProperty({ example: 'eip155:84532' })
  network!: string;

  @ApiProperty({ example: '0x5a3f0c1b9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a' })
  tx_hash!: string;

  @ApiProperty({ example: 'log:12', description: 'Which transfer of the transaction this is' })
  source!: string;

  @ApiProperty({ example: 'eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e' })
  asset!: string;

  @ApiProperty({ example: '10000000' })
  amount!: string;

  @ApiProperty({ example: 'confirmed' })
  status!: string;

  @ApiProperty({
    type: ReachedPaymentDto,
    nullable: true,
    description: '`null` when the transfer reached no payment that we know',
  })
  payment!: ReachedPaymentDto | null;
}

export class FoundTransferListDto {
  @ApiProperty({ type: [FoundTransferDto] })
  data!: readonly FoundTransferDto[];
}
