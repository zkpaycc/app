import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { decode, TokenCategory, Transaction } from '@zkpay/core';
import { ChannelResponse } from './dto';
import { DataSource } from 'typeorm';
import { Channel } from '../models/channel.model';
import { MAX_BIGSERIAL } from '../constants';
import { BlockchainTransaction } from '../models';

@Injectable()
export class GetChannelService {
  constructor(private dataSource: DataSource) {}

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
