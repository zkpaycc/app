import { faker } from '@faker-js/faker';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { MockProxy, mock } from 'jest-mock-extended';
import { DataSource } from 'typeorm';

import { BlockchainTransaction, Channel } from '../../models';
import { VerifyTransactionTask } from '.';
import { TransactionStatus } from '@zkpay/core';
import { EVMProviderFactory } from '../../services/transaction-parser';

describe('VerifyTransactionTask', () => {
  let dataSource: DataSource;
  let factory: MockProxy<EVMProviderFactory>;
  let task: VerifyTransactionTask;

  beforeEach(async () => {
    factory = mock<EVMProviderFactory>();
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Channel, BlockchainTransaction]),
      ],
      providers: [
        {
          provide: EVMProviderFactory,
          useValue: factory,
        },
        VerifyTransactionTask,
      ],
    }).compile();

    dataSource = module.get<DataSource>(DataSource);
    task = module.get(VerifyTransactionTask);
  });

  describe('process', () => {
    const chainId = 11155111;
    const job: Job = {
      id: faker.string.uuid(),
      data: {},
    } as any;
    let transaction: BlockchainTransaction;

    beforeEach(async () => {
      const channel = await dataSource.manager.save(Channel, {
        chainId,
        targetAddress: '0x12',
        contractAddress: '0x34',
        metadata: {
          amount: '5000000',
          tokenAddress: '0x78',
          webhookUrl: 'http://merchant.com/webhook',
        },
      });
      transaction = await dataSource.manager.save(BlockchainTransaction, {
        chainId,
        blockNumber: 999_999,
        hash: '0xabc123',
        channelId: channel.id,
        from: '0x56',
        to: '0x78',
        tokenContractAddress: '0x90',
        amount: '5000000',
        timestamp: Date.now(),
        status: TransactionStatus.Pending,
      });

      job.data.id = transaction.id;
    });

    describe('transaction not found', () => {
      beforeEach(() => {
        job.data.id = faker.string.uuid();
      });

      it('throws error', async () => {
        await expect(task.process(job)).rejects.toThrow(
          `Trandaction ${job.data.id} not found!`
        );
      });
    });

    describe('transaction was removed from chain (reorg)', () => {
      beforeEach(() => {
        factory.issue.mockReturnValue({
          getTransaction: jest.fn().mockResolvedValue(null),
        } as any);
      });

      it('throws error and updates transaction status to drop', async () => {
        await expect(task.process(job)).rejects.toThrow(
          `Transaction ${transaction.hash} was removed from chain (reorg).`
        );

        const updated = await dataSource.manager.findOne(
          BlockchainTransaction,
          {
            where: { id: transaction.id },
          }
        );
        expect(updated?.status).toEqual(TransactionStatus.Dropped);
      });
    });

    describe('transaction is confirmed on chain', () => {
      beforeEach(() => {
        factory.issue.mockReturnValue({
          getTransaction: jest.fn().mockResolvedValue({
            blockNumber: 1000000,
            hash: transaction.hash,
          }),
        } as any);
      });

      it('updates transaction status to Confirmed', async () => {
        await task.process(job);

        const updated = await dataSource.manager.findOne(
          BlockchainTransaction,
          {
            where: { id: transaction.id },
          }
        );
        expect(updated?.status).toEqual(TransactionStatus.Confirmed);
      });
    });
  });
});
