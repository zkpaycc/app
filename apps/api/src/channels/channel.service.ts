import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  decode,
  encode,
  getChainConfigOrThrow,
  TokenCategory,
  Transaction,
} from '@zkpay/core';
import { ChannelResponse, CreateChannelPayload } from './dto';
import { DataSource } from 'typeorm';
import { Channel } from '../models/channel.model';
import { MAX_BIGSERIAL } from '../constants';
import { ethers } from 'ethers';
import { generateAddressJobOptions, TaskQueue } from '../tasks/constants';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { BlockchainTransaction } from '../models';
import { validateWebhookUrl } from '../utils';

@Injectable()
export class ChannelService {
  constructor(
    private dataSource: DataSource,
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

    return encode({
      chainId: chainId,
      target: channel.targetAddress,
      salt: ethers.toBeHex(channel.id),
    });
  }

  async get(id: string): Promise<ChannelResponse> {
    const { chainId, target, salt } = this.safeDecode(id);

    const saltId = Number(salt);
    if (saltId > MAX_BIGSERIAL) {
      throw new BadRequestException(`Channel ${id} is invalid`);
    }

    const repository = this.dataSource.getRepository(Channel);
    const channel = await repository.findOne({
      where: {
        id: saltId,
        chainId,
        targetAddress: target,
      },
    });

    if (!channel) {
      throw new NotFoundException(`Channel ${id} not found!`);
    }

    if (!channel.contractAddress) {
      this.enqueueAddressGeneration(id);
    }

    const data = {
      id,
      chainId,
      targetAddress: target,
      contractAddress: channel.contractAddress,
    };
    const transactions = await this.getTransactions(channel);

    return { ...data, ...channel.metadata, ...{ transactions } };
  }

  private safeDecode(id: string) {
    try {
      return decode(id);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (_) {
      throw new BadRequestException(`Channel ${id} is invalid`);
    }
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

  private async getTransactions(channel: Channel): Promise<Transaction[]> {
    if (!channel.contractAddress) return [];

    const results = await this.dataSource
      .getRepository(BlockchainTransaction)
      .find({ where: { to: channel.contractAddress } });

    return results.map((r) => ({
      block: r.blockNumber,
      hash: r.hash,
      from: r.from,
      to: r.to,
      amount: r.amount,
      token: {
        address: r.tokenContractAddress,
        category: r.tokenContractAddress
          ? TokenCategory.ERC20
          : TokenCategory.Native,
      },
      timestamp: r.timestamp,
    }));
  }
}
