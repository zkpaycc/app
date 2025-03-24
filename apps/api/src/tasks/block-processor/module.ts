import { Module } from '@nestjs/common';

import { Chain11155111BlockProcessorTask } from './chain11155111-task';
import { Chain97BlockProcessorTask } from './chain97-task';
import { BlockProcessorModule } from '../../services/block-processor';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Block } from '../../models';

@Module({
  imports: [TypeOrmModule.forFeature([Block]), BlockProcessorModule],
  providers: [Chain97BlockProcessorTask, Chain11155111BlockProcessorTask],
})
export class BlockProcessorTaskModule {}
