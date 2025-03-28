import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ChannelPaymentStatus,
  decode,
  TokenCategory,
  Transaction,
} from '@zkpay/core';
import { ChannelResponse } from './dto';
import { DataSource } from 'typeorm';
import { Channel } from '../models/channel.model';
import { MAX_BIGSERIAL } from '../constants';
import { BlockchainTransaction } from '../models';
import { placeholderIdOnURL } from './constants';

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

    const redirectUrl = this.getRedirectURL(channel, id);
    const transactions = await this.getTransactions(channel);
    const status = this.computeStatus(channel, transactions);

    const data = {
      id,
      chainId,
      targetAddress: target,
      amount: channel.getAmount(),
      contractAddress: channel.contractAddress,
      status,
      redirectUrl,
      transactions,
    };

    return { ...channel.metadata, ...data };
  }

  private computeStatus(
    channel: Channel,
    transactions: Transaction[]
  ): ChannelPaymentStatus {
    const inTransactions = transactions.filter(
      (t) =>
        t.to == channel.contractAddress && // only care about incomming transactions
        t.token.address == channel.getTokenAddress() // NOTE: do not use === as null === undefined > false
    );

    if (inTransactions.length <= 0) {
      return ChannelPaymentStatus.Active;
    }

    const requestedAmount = channel.getAmount()
      ? BigInt(channel.getAmount())
      : 0n;
    const receivedAmount = inTransactions.reduce(
      (sum: bigint, tx: Transaction) => sum + BigInt(tx.amount),
      0n
    );

    if (receivedAmount < requestedAmount) return ChannelPaymentStatus.Partial;

    return ChannelPaymentStatus.Received;
  }

  private safeDecode(id: string) {
    try {
      return decode(id);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (_) {
      throw new BadRequestException(`Channel ${id} is invalid`);
    }
  }

  private getRedirectURL(channel: Channel, id: string) {
    const redirectUrl = channel.getRedirectUrl();
    if (!redirectUrl) return undefined;

    // Escape special regex characters in the placeholder
    const escapedPlaceholder = placeholderIdOnURL.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&'
    );
    const placeholderRegex = new RegExp(escapedPlaceholder, 'g');

    return redirectUrl.replace(placeholderRegex, id);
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
