import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('transactions')
export class BlockchainTransaction {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'chain_id', nullable: false })
  chainId: number;

  @Column({ name: 'block_number', nullable: false })
  blockNumber: number;

  @Column({ nullable: false })
  hash: string;

  @Column({ name: 'channel_id', nullable: false })
  channelId: number;

  @Column({ name: 'from_address', nullable: false })
  from: string;
  @Column({ name: 'to_address', nullable: false })
  to: string;

  @Column({ name: 'token_contract_address', nullable: true })
  tokenContractAddress: string;

  @Column({ nullable: false })
  amount: string;

  @Column({ nullable: false })
  timestamp: number;

  @Column({ nullable: false })
  status: string;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
