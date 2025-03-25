import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

@Entity('webhook_records')
export class WebhookRecord {
  @PrimaryColumn({ name: 'reference_id', type: 'uuid' })
  referenceId: string;

  @Column({ nullable: false })
  url: string;

  @Column({ name: 'request_data', nullable: false })
  requestData: string;

  @Column({ name: 'response_status' })
  responseStatus: number;

  @Column({ name: 'response_data' })
  responseData: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
