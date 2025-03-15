import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { computeForwarderAddress, encode } from '@zkpay/core';
import { CreateChannelPayload } from './dto/create-channel.payload';
import { DataSource } from 'typeorm';
import { Channel } from '../models/channel.model';

@Injectable()
export class ChannelService {
  constructor(private dataSource: DataSource) {}

  async create(payload: CreateChannelPayload) {
    const { chainId, targetAddress } = payload;

    const channel = await this.dataSource.transaction(async (manager) => {
      const channel = await manager.save(Channel, {
        chainId,
        targetAddress,
        metadata: {
          tokenAddress: payload.tokenAddress,
          amount: payload.amount,
          webhookUrl: payload.webhookUrl,
          redirectUrl: payload.redirectUrl,
        },
      });

      try {
        const contractAddress = computeForwarderAddress(
          chainId,
          targetAddress,
          BigInt(channel.id)
        );

        await manager.update(Channel, { id: channel.id }, { contractAddress });
      } catch (error) {
        throw new BadRequestException(error?.message);
      }

      return manager.findOne(Channel, { where: { id: channel.id } });
    });

    if (!channel) {
      throw new InternalServerErrorException('Failed to create channel');
    }

    return encode({
      chainId,
      target: channel.targetAddress,
      salt: channel.id.toString(),
    });
  }
}
