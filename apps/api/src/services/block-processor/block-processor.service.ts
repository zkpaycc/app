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
import {
  getChainConfigOrThrow,
  Transaction,
  TransactionStatus,
} from '@zkpay/core';
import {
  TaskQueue,
  verifyTxnJobOptions,
  webhookJobOptions,
} from '../../tasks/constants';
import { InjectFlowProducer } from '@nestjs/bullmq';
import { FlowProducer } from 'bullmq';

@Injectable()
export class BlockProcessorService {
  private readonly logger = new Logger(BlockProcessorService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly factory: TransactionParserFactory,
    @InjectFlowProducer('default') private readonly flow: FlowProducer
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

      await this.processTransactions(manager, data, transactions);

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

  private async processTransactions(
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

    const recordedTransactions = await this.persistTransactions(
      manager,
      matchingChannels,
      transactions
    );
    await this.onNewTransactions(recordedTransactions);
  }

  private persistTransactions(
    manager: EntityManager,
    matchingChannels: Channel[],
    transactions: Transaction[]
  ): Promise<BlockchainTransaction[]> {
    const results: BlockchainTransaction[] = [];
    for (const transaction of transactions) {
      if (transaction.from == transaction.to) continue;

      const channel = matchingChannels.find(
        (c) => c.contractAddress.toLowerCase() === transaction.to.toLowerCase()
      );
      if (!channel) continue;

      results.push(
        manager.create(BlockchainTransaction, {
          chainId: channel.chainId,
          blockNumber: transaction.block,
          hash: transaction.hash,
          channelId: channel.id,
          from: transaction.from,
          to: transaction.to,
          amount: transaction.amount,
          status: TransactionStatus.Pending,
          tokenContractAddress: transaction.token.address,
          type: transaction.token.category,
          timestamp: transaction.timestamp,
        })
      );
    }
    return manager.save(results);
  }

  private async onNewTransactions(transactions: BlockchainTransaction[]) {
    if (transactions.length < 0) return;

    const config = getChainConfigOrThrow(transactions[0].chainId);
    await this.flow.addBulk(
      transactions.map((transaction) => ({
        name: transaction.id,
        queueName: TaskQueue.WebhookTransaction,
        data: { id: transaction.id },
        opts: webhookJobOptions,
        children: [
          {
            name: transaction.id,
            data: { id: transaction.id },
            queueName: TaskQueue.VerifyTransaction,
            opts: {
              ...verifyTxnJobOptions,
              delay: config.confirmations * config.blockInterval,
            },
          },
        ],
      }))
    );
  }
}
