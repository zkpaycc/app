import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { bullConfig, typeormConfig } from './configs';
import { ChannelModule } from './channels';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { TasksModule } from './tasks';
import { AppService } from './app.service';
import { OperationWalletService } from './services/operation-wallet';
import { RedisModule } from '@nestjs-modules/ioredis';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    RedisModule.forRootAsync({
      useFactory: () => ({
        type: 'single',
        url: process.env.REDIS_URL,
      }),
    }),
    TypeOrmModule.forRoot(typeormConfig),
    BullModule.forRoot(bullConfig),
    TasksModule,
    ChannelModule,
  ],
  controllers: [AppController],
  providers: [AppService, OperationWalletService],
})
export class AppModule {}
