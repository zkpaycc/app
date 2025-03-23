import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

export enum BlockStatus {
  Pending = 'pending',
  NotAvailable = 'not-available',
  Completed = 'completed',
}

@Entity('blocks')
export class Block {
  @PrimaryColumn()
  number: number;

  @Column({ name: 'chain_id', nullable: false })
  chainId: number;

  @Column({ nullable: false })
  status: string;

  @Column({ nullable: false, default: 0 })
  attempt: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
