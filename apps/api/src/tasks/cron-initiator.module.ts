import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TaskQueue } from './constants';
import { CronInitiatorService } from './cron-initiator.service';
import { RedisMutex } from '../services/mutex';

@Module({
  imports: [
    BullModule.registerQueue(
      { name: TaskQueue.LatestBlockProcessor },
      { name: TaskQueue.AutoSettlement }
    ),
  ],
  providers: [CronInitiatorService, RedisMutex],
})
export class CronInitiatorModule {}
