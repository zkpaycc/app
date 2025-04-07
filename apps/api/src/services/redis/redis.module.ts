import { DynamicModule, Global, Module, Provider } from '@nestjs/common';
import { Redis, RedisOptions } from 'ioredis';

export const REDIS_CLIENT = 'REDIS_CLIENT';

@Global()
@Module({})
export class RedisModule {
  static forRoot(params: {
    connectionUrl: string;
    options: RedisOptions;
  }): DynamicModule {
    const { connectionUrl, options } = params;
    const redisProvider: Provider = {
      provide: REDIS_CLIENT,
      useFactory: () => new Redis(connectionUrl, options),
    };

    return {
      module: RedisModule,
      providers: [redisProvider],
      exports: [redisProvider],
    };
  }
}
