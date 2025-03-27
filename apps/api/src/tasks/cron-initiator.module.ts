import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TaskQueue } from './constants';
import { CronInitiatorService } from './cron-initiator.service';

@Module({
  imports: [
    BullModule.registerQueue(
      { name: TaskQueue.LatestBlockProcessor },
      { name: TaskQueue.AutoSettlement }
    ),
  ],
  providers: [CronInitiatorService],
})
export class CronInitiatorModule {}
