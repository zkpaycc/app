import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { computeForwarderAddress, decode, encode } from '@zkpay/core';
import { ChannelResponse, CreateChannelPayload } from './dto';
import { DataSource } from 'typeorm';
import { Channel } from '../models/channel.model';
import { MAX_BIGSERIAL } from '../constants';
import { ethers } from 'ethers';
import { EtherscanAdapterService } from '../adaptors';

@Injectable()
export class ChannelService {
  constructor(
    private dataSource: DataSource,
    private readonly etherscan: EtherscanAdapterService
  ) {}

  async create(payload: CreateChannelPayload) {
    const { chainId, targetAddress } = payload;

    const channel = await this.dataSource.transaction(async (manager) => {
      const channel = await manager.save(Channel, {
        chainId,
        targetAddress,
        metadata: {
          ...payload.metadata,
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
        throw new BadRequestException((error as any).message);
      }

      return manager.findOne(Channel, { where: { id: channel.id } });
    });

    if (!channel) {
      throw new InternalServerErrorException('Failed to create channel');
    }

    return encode({
      chainId,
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

    const data = {
      id,
      chainId,
      targetAddress: target,
      contractAddress: channel.contractAddress,
    };

    const tokenAddress = channel.metadata['tokenAddress'] as string;
    const transactions = await this.etherscan.getTransactions(
      chainId,
      channel.contractAddress,
      tokenAddress
    );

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
}
