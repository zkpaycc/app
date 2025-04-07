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
  TransactionStatus,
} from '@zkpay/core';
import {
  ChannelResponse,
  GetChannelQuery,
  OrderDirection,
} from '../api/channels/dto';
import { DataSource, Not } from 'typeorm';
import { Channel } from '../models/channel.model';
import { MAX_BIGSERIAL } from '../constants';
import { BlockchainTransaction } from '../models';
import { placeholderIdOnURL } from '../api/channels/constants';
import { paginate, Pagination } from 'nestjs-typeorm-paginate';
import { encode } from '../api/channels/utils';

@Injectable()
export class GetChannelService {
  constructor(private dataSource: DataSource) {}

  async find(query: GetChannelQuery): Promise<Pagination<ChannelResponse>> {
    const direction = query?.order?.direction || OrderDirection.Desc;
    let queryBuilder = this.dataSource
      .getRepository(Channel)
      .createQueryBuilder('channel')
      .leftJoinAndMapMany(
        'channel.transactions',
        BlockchainTransaction,
        'transaction',
        'transaction.channelId = channel.id'
      )
      .orderBy({ 'channel.createdAt': direction });

    if (query.creatorAddress) {
      queryBuilder = queryBuilder.where({
        creatorAddress: query.creatorAddress,
      });
    }
    if (query.contractAddress) {
      queryBuilder = queryBuilder.where({
        contractAddress: query.contractAddress,
      });
    }
    if (query.targetAddress) {
      queryBuilder = queryBuilder.where({
        targetAddress: query.targetAddress,
      });
    }

    const { items, meta, links } = await paginate<
      Channel & { transactions: BlockchainTransaction[] }
    >(queryBuilder as any, { page: query.page, limit: query.limit });

    return new Pagination(
      items.map((item) => {
        const transactions = item.transactions.map(this.normalizeTransaction);
        const id = encode(item);
        return this.normalize(id, item, transactions);
      }),
      meta,
      links
    );
  }

  async findById(id: string): Promise<ChannelResponse> {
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

    const transactions = await this.getTransactions(channel);
    return this.normalize(id, channel, transactions);
  }

  private normalize(
    id: string,
    channel: Channel,
    transactions: Transaction[]
  ): ChannelResponse {
    const redirectUrl = this.getRedirectURL(channel, id);
    const status = this.computeStatus(channel, transactions);

    const data = {
      id,
      chainId: channel.chainId,
      targetAddress: channel.targetAddress,
      amount: channel.getAmount(),
      contractAddress: channel.contractAddress,
      status,
      redirectUrl,
      transactions,
      createdAt: channel.createdAt.toISOString(),
    };

    return { ...channel.getNormalizedMetadata(), ...data };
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

  safeDecode(id: string) {
    try {
      return decode(id);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (_) {
      throw new NotFoundException(`Channel ${id} is invalid`);
    }
  }

  private getRedirectURL(channel: Channel, id: string) {
    const redirectUrl = channel.getRedirectUrl();
    if (!redirectUrl) return undefined;

    return redirectUrl.split(placeholderIdOnURL).join(id.toString());
  }

  private async getTransactions(channel: Channel): Promise<Transaction[]> {
    if (!channel.contractAddress) return [];

    const results = await this.dataSource
      .getRepository(BlockchainTransaction)
      .find({
        where: {
          to: channel.contractAddress,
          status: Not(TransactionStatus.Dropped),
        },
      });

    return results.map(this.normalizeTransaction);
  }

  private normalizeTransaction(
    transaction: BlockchainTransaction
  ): Transaction {
    return {
      block: transaction.blockNumber,
      hash: transaction.hash,
      from: transaction.from,
      to: transaction.to,
      amount: transaction.amount,
      token: {
        address: transaction.tokenContractAddress,
        category: transaction.tokenContractAddress
          ? TokenCategory.ERC20
          : TokenCategory.Native,
      },
      timestamp: transaction.timestamp,
    };
  }
}
