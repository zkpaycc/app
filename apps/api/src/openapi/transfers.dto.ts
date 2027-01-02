import { PAYMENT_STATUSES } from '@app/domain';
import { ApiProperty } from '#openapi-decorators';
import { PAYMENT, TRANSFER } from './examples.dto.js';
import { ApiOpenEnum } from './open-enum.js';

export class ReachedPaymentDto {
  @ApiProperty({ example: PAYMENT.ref, description: 'The short code of the payment.' })
  ref!: string;

  @ApiOpenEnum(PAYMENT_STATUSES, {
    example: PAYMENT.status,
    description: 'The status of the payment, as in `GET /v2/payments/{id}`.',
  })
  status!: string;

  @ApiProperty({
    example: PAYMENT.network,
    description: 'The network that the payment asks to be paid on, as a CAIP-2 id.',
  })
  network!: string;
}

export class FoundTransferDto {
  @ApiProperty({
    example: TRANSFER.network,
    description: 'The network of the transaction, as a CAIP-2 id.',
  })
  network!: string;

  @ApiProperty({
    example: TRANSFER.tx_hash,
    description: 'The hash of the transaction.',
  })
  tx_hash!: string;

  @ApiProperty({
    example: TRANSFER.source,
    description:
      'Which transfer of the transaction this is, because one transaction can hold several.',
  })
  source!: string;

  @ApiProperty({
    example: TRANSFER.asset,
    description: 'The asset that arrived, as a CAIP-19 id.',
  })
  asset!: string;

  @ApiProperty({
    example: TRANSFER.amount,
    description: 'The amount in the smallest unit of `asset`, as digits.',
  })
  amount!: string;

  @ApiOpenEnum(['detected', 'confirmed', 'dropped'], {
    example: TRANSFER.status,
    description:
      '`detected`: on the network but not confirmed. `confirmed`: counted. `dropped`: the network undid it before it was confirmed.',
  })
  status!: string;

  @ApiProperty({
    type: ReachedPaymentDto,
    nullable: true,
    description:
      'The payment that the transfer reached. `null` if zkpay could not match it to one.',
  })
  payment!: ReachedPaymentDto | null;
}

export class FoundTransferListDto {
  @ApiProperty({
    type: [FoundTransferDto],
    description: 'The transfers of the transaction. Empty if zkpay recorded none.',
  })
  data!: readonly FoundTransferDto[];
}
