import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel, Block, BlockchainTransaction } from '../../models';
import { BlockProcessorService } from './block-processor.service';
import { TransactionParserModule } from '../transaction-parser';
import { BullModule } from '@nestjs/bullmq';
import { TaskQueue } from '../../tasks/constants';

@Module({
  imports: [
    TypeOrmModule.forFeature([Channel, Block, BlockchainTransaction]),
    TransactionParserModule,
    BullModule.registerQueue({ name: TaskQueue.WebhookTransaction }),
  ],
  providers: [BlockProcessorService],
  exports: [BlockProcessorService],
})
export class BlockProcessorModule {}
