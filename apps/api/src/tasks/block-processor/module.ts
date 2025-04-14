import { Module } from '@nestjs/common';

import { Chain97BlockProcessorTask } from './chain97-task';
import { Chain84532BlockProcessorTask } from './chain84532-task';
import { Chain11155111BlockProcessorTask } from './chain11155111-task';
import { BlockProcessorModule } from '../../services/block-processor';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Block } from '../../models';

@Module({
  imports: [TypeOrmModule.forFeature([Block]), BlockProcessorModule],
  providers: [
    Chain97BlockProcessorTask,
    Chain84532BlockProcessorTask,
    Chain11155111BlockProcessorTask,
  ],
})
export class BlockProcessorTaskModule {}
