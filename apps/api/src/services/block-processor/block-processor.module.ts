import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel, Block, BlockchainTransaction } from '../../models';
import { BlockProcessorService } from './block-processor.service';
import { TransactionParserModule } from '../transaction-parser';

@Module({
  imports: [
    TypeOrmModule.forFeature([Channel, Block, BlockchainTransaction]),
    TransactionParserModule,
  ],
  providers: [BlockProcessorService],
  exports: [BlockProcessorService],
})
export class BlockProcessorModule {}
