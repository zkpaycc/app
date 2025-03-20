import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { bullConfig, typeormConfig } from './configs';
import { ChannelModule } from './channels';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { TasksModule } from './tasks';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forRoot(typeormConfig),
    BullModule.forRoot(bullConfig),
    TasksModule,
    ChannelModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
