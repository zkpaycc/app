import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { getChainConfigOrThrow } from '@zkpay/core';
import { ChannelResponse, CreateChannelPayload } from './dto';
import { DataSource } from 'typeorm';
import { Channel } from '../models/channel.model';
import { ethers } from 'ethers';
import { generateAddressJobOptions, TaskQueue } from '../tasks/constants';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { validateWebhookUrl } from '../utils';
import { GetChannelService } from './get-channel.service';
import { encode } from './utils';
import { concat, from, map, Observable } from 'rxjs';
import { StreamService } from '../services/stream';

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

    const initial = from(this.get(id)).pipe(map((data) => ({ data })));
    const stream = new Observable((observer) => {
      let unsubscribe: () => void;

      this.streamService
        .subscribeToChannel(Number(channelId), async (_) => {
          try {
            observer.next({ data: await this.get(id) });
          } catch (error) {
            observer.error(error);
            this.logger.error('stream error:', (error as Error).message);
          }
        })
        .then((unsubFn) => {
          unsubscribe = unsubFn;
        })
        .catch((error) => {
          observer.error(error);
        });

      return () => {
        if (unsubscribe) {
          unsubscribe();
        }
        observer.complete();
      };
    });

    return concat(initial, stream);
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
