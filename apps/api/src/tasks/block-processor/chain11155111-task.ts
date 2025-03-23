import { Processor } from '@nestjs/bullmq';

import { BlockProcessorTask } from './block-processor.task';
import { TaskQueue } from '../constants';
import { DataSource } from 'typeorm';
import { BlockProcessorService } from '../../services/block-processor';

@Processor(TaskQueue.Chain11155111BlockProcessor, {
  concurrency: 10,
  limiter: {
    max: 10,
    duration: 1000,
  },
})
export class Chain11155111BlockProcessorTask extends BlockProcessorTask {
  constructor(
    protected override readonly dataSource: DataSource,
    protected override readonly processor: BlockProcessorService
  ) {
    super(dataSource, processor);
  }
}
