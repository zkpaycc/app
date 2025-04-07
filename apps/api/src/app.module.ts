import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { bullConfig, typeormConfig } from './configs';
import { ChannelModule } from './api/channels';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { TasksModule } from './tasks';
import { AppService } from './app.service';
import { OperationWalletService } from './services/operation-wallet';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthModule } from './api/auth';
import { RedisModule } from './services/redis';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot(typeormConfig),
    RedisModule.forRoot({
      connectionUrl: process.env.REDIS_URL!,
      options: {
        maxRetriesPerRequest: null,
      },
    }),
    BullModule.forRoot(bullConfig),
    TasksModule,
    AuthModule,
    ChannelModule,
  ],
  controllers: [AppController],
  providers: [AppService, OperationWalletService],
})
export class AppModule {}
