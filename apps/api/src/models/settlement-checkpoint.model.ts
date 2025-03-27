import { Entity, PrimaryColumn } from 'typeorm';

@Entity('settlement_checkpoints')
export class SettlementCheckpoint {
  @PrimaryColumn()
  timestamp: Date;
}
