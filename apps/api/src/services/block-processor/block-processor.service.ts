import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { TransactionParserFactory } from '../transaction-parser';
import {
  Block,
  BlockchainTransaction,
  BlockStatus,
  Channel,
} from '../../models';
import { isExecuteUnderTest } from '../../configs';
import { Transaction } from '@zkpay/core';
import { TaskQueue, webhookJobOptions } from '../../tasks/constants';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class BlockProcessorService {
  private readonly logger = new Logger(BlockProcessorService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly factory: TransactionParserFactory,
    @InjectQueue(TaskQueue.WebhookTransaction)
    private readonly webhookQueue: Queue
  ) {}

  async process(data: { chainId: number; block: number }) {
    // soft validate without locking to quickly return without actually processing the transaction
    const block = await this.softVerifyBlock(data);
    if (!block) {
      this.logger.warn(
        `${JSON.stringify(data)}: is invalid - no pending block to process`
      );
      return;
    }

    const parser = this.factory.issue(data.chainId);
    const transactions = await parser.parse(data.block);

    await this.dataSource.transaction(async (manager) => {
      // validate here to make sure no race condition end-up possible duplicate records
      const isValid = await this.isValidRequest(manager, data);
      if (!isValid) {
        return;
      }

      await this.persistTransactions(manager, data, transactions);

      await manager.update(
        Block,
        { number: data.block },
        { status: BlockStatus.Completed, attempt: () => 'attempt + 1' }
      );
    });
  }

  private async softVerifyBlock(data: {
    chainId: number;
    block: number;
  }): Promise<Block | null> {
    return this.dataSource.manager
      .getRepository(Block)
      .createQueryBuilder('block')
      .where({
        chainId: data.chainId,
        number: data.block,
        status: In([BlockStatus.Pending, BlockStatus.NotAvailable]),
      })
      .getOne();
  }

  private async isValidRequest(
    manager: EntityManager,
    data: { chainId: number; block: number }
  ): Promise<boolean> {
    const query = manager
      .getRepository(Block)
      .createQueryBuilder('block')
      .where({ chainId: data.chainId, number: data.block });

    if (!isExecuteUnderTest()) {
      query.setLock('pessimistic_partial_write');
    }

    const result = query.getOne();
    const isValid = !!result;
    if (!isValid) {
      this.logger.warn(
        `${JSON.stringify(data)}: is invalid - no pending block to process`
      );
    }

    return isValid;
  }

  private async findMatchingChannels(
    manager: EntityManager,
    chainId: number,
    addresses: string[]
  ): Promise<Channel[]> {
    return manager.find(Channel, {
      where: {
        contractAddress: In(addresses),
        chainId,
      },
    });
  }

  private async persistTransactions(
    manager: EntityManager,
    data: { chainId: number; block: number },
    transactions: Transaction[]
  ): Promise<void> {
    const targetAddresses = transactions.map((t) => t.to);
    const matchingChannels = await this.findMatchingChannels(
      manager,
      data.chainId,
      targetAddresses
    );
    if (matchingChannels.length <= 0) {
      this.logger.log(
        `does not detect any incoming transactions in ${data.chainId} #${data.block}`
      );
      return;
    }

    const addresses = matchingChannels.map((c) =>
      c.contractAddress.toLowerCase()
    );

    this.logger.log(
      `transactions found in in ${data.chainId} #${
        data.block
      } to ${JSON.stringify(addresses)}`
    );

    const inTransactions = transactions
      .filter((t) => t.from != t.to && addresses.includes(t.to.toLowerCase()))
      .map((t) =>
        manager.create(BlockchainTransaction, {
          chainId: data.chainId,
          blockNumber: t.block,
          hash: t.hash,
          from: t.from,
          to: t.to,
          amount: t.amount,
          tokenContractAddress: t.token.address,
          type: t.token.category,
          timestamp: t.timestamp,
        })
      );

    const recordedTransactions = await manager.save(inTransactions);
    await this.onNewTransactions(recordedTransactions);
  }

  private async onNewTransactions(transactions: BlockchainTransaction[]) {
    await this.webhookQueue.addBulk(
      transactions.map((transaction) => ({
        name: transaction.id,
        data: { id: transaction.id },
        opts: webhookJobOptions,
      }))
    );
  }
}
