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
}
