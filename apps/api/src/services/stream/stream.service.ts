import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
} from '@nestjs/common';
import createSubscriber, { Subscriber } from 'pg-listen';
import { Redis } from 'ioredis';
import { InjectRedis } from '@nestjs-modules/ioredis';

const channelName = 'new_transactions';

@Injectable()
export class StreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StreamService.name);

  private pgListener: Subscriber;
  private subscriber: Redis;
  private subscriptions: Map<string, Set<(message: string) => void>> =
    new Map();

  constructor(@InjectRedis() private redis: Redis) {}

  async onModuleInit() {
    // Initialize PostgreSQL listener
    this.pgListener = createSubscriber({
      connectionString: process.env.DATABASE_URL,
    });

    // Initialize single Redis subscriber
    this.subscriber = this.redis.duplicate(); // Only one subscriber per instance

    this.pgListener.events.on('error', (error: any) => {
      this.logger.error('PostgreSQL listener error:', error);
    });

    this.subscriber.on('error', (error) => {
      this.logger.error('Redis subscriber error:', error);
    });

    await this.pgListener.connect();
    await this.pgListener.listenTo(channelName);

    // Forward PostgreSQL notifications to Redis
    this.pgListener.notifications.on(channelName, async (payload) => {
      try {
        const channelId = payload.record?.channel_id;
        if (!channelId) {
          this.logger.warn('No channel_id found in payload:', payload);
          return;
        }

        const redisChannel = `stream:channel:${channelId}`;
        this.logger.log(`new event on ${redisChannel}`);
        await this.redis.publish(redisChannel, JSON.stringify(payload.record));
      } catch (error) {
        this.logger.error('Error processing notification:', error);
      }
    });

    this.subscriber.on('message', (channel, message) => {
      const callbacks = this.subscriptions.get(channel);
      if (callbacks) {
        callbacks.forEach((callback) => callback(message));
      }
    });
  }

  async onModuleDestroy() {
    await this.pgListener.close();
    await this.subscriber.quit();
  }

  async subscribeToChannel(
    channelId: number,
    callback: (message: string) => void
  ) {
    const channel = `stream:channel:${channelId}`;
    let callbacks = this.subscriptions.get(channel);
    if (!callbacks) {
      callbacks = new Set();
      this.subscriptions.set(channel, callbacks);
      await this.subscriber.subscribe(channel);
    }
    callbacks.add(callback);
    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0) {
        this.subscriber.unsubscribe(channel);
        this.subscriptions.delete(channel);
      }
    };
  }
}
