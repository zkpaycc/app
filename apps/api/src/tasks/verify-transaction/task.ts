import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DataSource } from 'typeorm';

import { BlockchainTransaction } from '../../models';
import { TaskQueue } from '../constants';
import { EVMProviderFactory } from '../../services/transaction-parser';
import { TransactionStatus } from '@zkpay/core';

@Processor(TaskQueue.VerifyTransaction, {
  concurrency: 5,
})
export class VerifyTransactionTask extends WorkerHost {
  private readonly logger = new Logger(VerifyTransactionTask.name);

  constructor(
    private readonly factory: EVMProviderFactory,
    private readonly datasource: DataSource
  ) {
    super();
  }

  async process(job: Job): Promise<any> {
    this.logger.log(`start ${job.id} payload: ${JSON.stringify(job.data)}`);

    const transactionId = job.data.id;
    const transaction = await this.datasource.manager.findOne(
      BlockchainTransaction,
      {
        where: { id: transactionId },
      }
    );
    if (!transaction) {
      throw new Error(`Trandaction ${transactionId} not found!`);
    }

    const tx = await this.factory
      .issue(transaction.chainId)
      .getTransaction(transaction.hash);

    if (!tx || !tx.blockNumber) {
      await this.datasource.manager.update(
        BlockchainTransaction,
        { id: transaction.id },
        { status: TransactionStatus.Dropped }
      );
      throw new Error(
        `Transaction ${transaction.hash} was removed from chain (reorg).`
      );
    }

    await this.datasource.manager.update(
      BlockchainTransaction,
      { id: transaction.id },
      { status: TransactionStatus.Confirmed }
    );

    this.logger.log(`completing ${job.id}`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, error: Error) {
    this.logger.error(`${job.id} error: ${error}`);
  }
}
