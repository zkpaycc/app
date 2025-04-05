import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { getChainConfigOrThrow } from '@zkpay/core';
import { ChannelResponse, CreateChannelPayload } from './dto';
import { DataSource } from 'typeorm';
import { Channel } from '../../models/channel.model';
import { ethers } from 'ethers';
import { generateAddressJobOptions, TaskQueue } from '../../tasks/constants';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { validateWebhookUrl } from '../../utils';
import { GetChannelService } from '../../services';
import { encode } from './utils';
import {
  Observable,
  from,
  concat,
  interval,
  merge,
  defer,
  Subject,
} from 'rxjs';
import { map, takeUntil, finalize, share } from 'rxjs/operators';
import { StreamService } from '../../services/stream';

@Injectable()
export class ChannelService {
  private readonly logger = new Logger(ChannelService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly getChannelService: GetChannelService,
    private readonly streamService: StreamService,
    @InjectQueue(TaskQueue.ChannelAddress)
    private readonly addressQueue: Queue
  ) {}

  async create(payload: CreateChannelPayload) {
    const { chainId, targetAddress, webhookUrl } = payload;

    this.validateChainId(chainId);
    this.validateAddress(targetAddress);
    await this.validateWebhookUrlIfPresent(webhookUrl);

    const channel = await this.dataSource.manager.save(Channel, {
      creatorAddress: payload.requester,
      chainId,
      targetAddress,
      metadata: {
        ...payload.metadata,
        tokenAddress: payload.tokenAddress,
        amount: payload.amount,
        webhookUrl: webhookUrl,
        redirectUrl: payload.redirectUrl,
      },
    });

    return encode(channel);
  }

  async get(id: string): Promise<ChannelResponse> {
    const record = await this.getChannelService.findById(id);
    if (!record.contractAddress) {
      this.enqueueAddressGeneration(id);
    }
    return record;
  }

  streamChannelEvents(id: string): Observable<unknown> {
    const { salt: channelId } = this.getChannelService.safeDecode(id);

    // 1. Initial Data Fetch
    const initial$ = from(this.get(id)).pipe(
      map((data) => ({ data: { channel: data } }))
    );

    // 2. Shared teardown trigger
    const teardown$ = new Subject<void>();

    // 3. Real-time Data Stream (SINGLE SOURCE)
    const dataStream$ = defer(() => {
      let unsubscribe: () => void;

      return new Observable<{ data: any }>((subscriber) => {
        this.streamService
          .subscribeToChannel(Number(channelId), async (_) => {
            try {
              const data = await this.get(id);
              subscriber.next({ data: { channel: data } });
            } catch (error) {
              this.logger.error('stream error:', (error as Error)?.message);
              subscriber.error(error);
            }
          })
          .then((unsubFn) => (unsubscribe = unsubFn));
      }).pipe(
        finalize(() => {
          unsubscribe?.();
          teardown$.next(); // Signal cleanup to other streams
        }),
        share() // Critical for single subscription
      );
    });

    // 4. Ping Stream (dependent on dataStream$ but doesn't trigger subscription)
    const pingStream$ = interval(30000).pipe(
      map(() => ({ data: { ping: new Date().toISOString() } })),
      takeUntil(teardown$) // Stops when dataStream$ finalizes
    );

    // 5. Combined Stream (merge AFTER ensuring single subscription)
    return concat(
      initial$,
      merge(
        dataStream$, // Only subscribed to here
        pingStream$
      )
    );
  }

  private validateChainId(chainId: number) {
    try {
      return getChainConfigOrThrow(chainId);
    } catch (error) {
      throw new BadRequestException((error as any).message);
    }
  }

  private validateAddress(address: string) {
    if (!ethers.isAddress(address)) {
      throw new BadRequestException(`Address ${address} is invalid`);
    }
  }

  private async validateWebhookUrlIfPresent(url?: string) {
    if (url) {
      await validateWebhookUrl(url);
    }
  }

  private async enqueueAddressGeneration(id: string) {
    await this.addressQueue.add(id, { id }, generateAddressJobOptions);
  }
}
