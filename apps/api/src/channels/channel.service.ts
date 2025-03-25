import { BadRequestException, Injectable } from '@nestjs/common';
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

@Injectable()
export class ChannelService {
  constructor(
    private dataSource: DataSource,
    private getChannelService: GetChannelService,
    @InjectQueue(TaskQueue.ChannelAddress)
    private readonly addressQueue: Queue
  ) {}

  async create(payload: CreateChannelPayload) {
    const { chainId, targetAddress, webhookUrl } = payload;

    this.validateChainId(chainId);
    this.validateAddress(targetAddress);
    await this.validateWebhookUrlIfPresent(webhookUrl);

    const channel = await this.dataSource.manager.save(Channel, {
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
    const record = await this.getChannelService.get(id);
    if (!record.contractAddress) {
      this.enqueueAddressGeneration(id);
    }
    return record;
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
