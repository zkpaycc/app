import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

@Entity('channels')
export class Channel {
  @PrimaryGeneratedColumn('increment')
  id: number;

  @Column({ name: 'creator_address', nullable: true })
  creatorAddress: string;

  @Column({ name: 'chain_id' })
  chainId: number;

  @Column({ name: 'target_address' })
  targetAddress: string;

  @Column({ name: 'contract_address', nullable: true })
  contractAddress: string;

  @Column({ type: 'json', default: '{}' })
  metadata: Record<string, unknown>;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  getAmount = () => this.metadata['amount'] as string;
  getTokenAddress = () => this.metadata['tokenAddress'] as string | undefined;
  getRedirectUrl = () => this.metadata['redirectUrl'] as string | undefined;
  getWebhookUrl = () => this.metadata['webhookUrl'] as string | undefined;
  getReferenceId = () => this.metadata['referenceId'] as string | undefined;
  getNormalizedMetadata = () => {
    const {
      amount,
      tokenAddress,
      redirectUrl,
      webhookUrl,
      referenceId,
      ...rest
    } = this.metadata || {};
    const hasMetadata = rest && Object.keys(rest).length > 0;
    return {
      amount: this.getAmount(),
      tokenAddress: this.getTokenAddress(),
      redirectUrl: this.getRedirectUrl(),
      webhookUrl: this.getWebhookUrl(),
      referenceId: typeof referenceId === 'string' ? referenceId : undefined,
      metadata: hasMetadata ? rest : undefined,
    };
  };
}
