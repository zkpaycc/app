import { faker } from '@faker-js/faker';
import { Test, TestingModule } from '@nestjs/testing';
import { mock, MockProxy } from 'jest-mock-extended';

import { BlockProcessorService } from './block-processor.service';
import {
  TransactionParser,
  TransactionParserFactory,
  TransactionParserModule,
} from '../transaction-parser';
import { DataSource } from 'typeorm';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Block,
  BlockchainTransaction,
  BlockStatus,
  Channel,
} from '../../models';
import { TokenCategory, Transaction } from '@zkpay/core';
import { getFlowProducerToken } from '@nestjs/bullmq';
import {
  TaskQueue,
  verifyTxnJobOptions,
  webhookJobOptions,
} from '../../tasks/constants';
import { FlowProducer } from 'bullmq';

describe('BlockProcessorService', () => {
  const parser = mock<TransactionParser>();
  let dataSource: DataSource;
  let flowProducer: MockProxy<FlowProducer>;
  let service: BlockProcessorService;

  beforeEach(async () => {
    flowProducer = mock<FlowProducer>();
    const factory = mock<TransactionParserFactory>();
    factory.issue.mockReturnValue(parser);

    const module: TestingModule = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Channel, Block, BlockchainTransaction]),
        TransactionParserModule,
      ],
      providers: [
        {
          provide: getFlowProducerToken(),
          useValue: flowProducer,
        },
        {
          provide: TransactionParserFactory,
          useValue: factory,
        },
        BlockProcessorService,
      ],
    }).compile();

    service = module.get(BlockProcessorService);
    dataSource = module.get(DataSource);
  });

  describe('process', () => {
    const chainId = 11155111;
    const block = faker.number.int();
    const transactions: Transaction[] = [
      {
        block,
        from: faker.finance.ethereumAddress(),
        to: faker.finance.ethereumAddress(),
        amount: '80000000000000000',
        token: { category: TokenCategory.Native },
        hash: '0x11',
        timestamp: Date.now(),
      },
      {
        block,
        from: faker.finance.ethereumAddress(),
        to: faker.finance.ethereumAddress(),
        amount: '500000000000000000',
        token: { category: TokenCategory.Native },
        hash: '0x22',
        timestamp: Date.now(),
      },
      {
        block,
        from: faker.finance.ethereumAddress(),
        to: faker.finance.ethereumAddress(),
        amount: '10000000000000000000',
        token: {
          category: TokenCategory.ERC20,
          address: '0x3F4B6664338F23d2397c953f2AB4Ce8031663f80',
        },
        hash: '0x33',
        timestamp: Date.now(),
      },
    ];

    beforeEach(() => {
      parser.parse.mockResolvedValue(transactions);
    });

    describe('block does not exist', () => {
      it('does nothing', async () => {
        await service.process({ chainId, block });

        expect(parser.parse).toHaveBeenCalledTimes(0);
        expect(dataSource.manager.count(BlockchainTransaction)).resolves.toBe(
          0
        );
      });
    });

    describe('block is not in pending to process', () => {
      beforeEach(() => {
        dataSource.manager.create(Block, {
          number: block,
          chainId,
          status: BlockStatus.Completed,
        });
      });

      it('does nothing', async () => {
        await service.process({ chainId, block });

        expect(parser.parse).toHaveBeenCalledTimes(0);
        expect(dataSource.manager.count(BlockchainTransaction)).resolves.toBe(
          0
        );
      });
    });

    describe('block is pending to process', () => {
      beforeEach(async () => {
        await dataSource.manager.save(Block, {
          number: block,
          chainId,
          status: BlockStatus.Pending,
        });
      });

      describe('block transactions does not match any channel address', () => {
        beforeEach(async () => {
          await dataSource.manager.save(Channel, {
            chainId,
            targetAddress: faker.finance.ethereumAddress(),
            contractAddress: faker.finance.ethereumAddress(),
          });
        });

        it('does not save transactions', async () => {
          await service.process({ chainId, block });

          expect(dataSource.manager.count(BlockchainTransaction)).resolves.toBe(
            0
          );
        });

        it('updates block status to Completed and increments attempt', async () => {
          await service.process({ chainId, block });

          const updatedBlock = await dataSource.manager.findOne(Block, {
            where: { number: block },
          });

          expect(updatedBlock!.status).toBe(BlockStatus.Completed);
          expect(updatedBlock!.attempt).toBe(1);
        });
      });

      describe('some block transactions match channel addresses', () => {
        beforeEach(async () => {
          await dataSource.manager.save(Channel, [
            {
              chainId,
              targetAddress: faker.finance.ethereumAddress(),
              contractAddress: transactions[0].to,
            },
            {
              chainId,
              targetAddress: faker.finance.ethereumAddress(),
              contractAddress: transactions[2].to,
            },
          ]);
        });

        it('saves matched transaction', async () => {
          await service.process({ chainId, block });

          const [transaction1, transaction2] = await dataSource.manager.find(
            BlockchainTransaction
          );
          expect(transaction1).toMatchObject({
            chainId,
            blockNumber: transactions[0].block,
            hash: transactions[0].hash,
            from: transactions[0].from,
            to: transactions[0].to,
            tokenContractAddress: null,
            amount: transactions[0].amount,
          });
          expect(transaction2).toMatchObject({
            chainId,
            blockNumber: transactions[2].block,
            hash: transactions[2].hash,
            from: transactions[2].from,
            to: transactions[2].to,
            tokenContractAddress: transactions[2].token.address,
            amount: transactions[2].amount,
          });
        });

        it('updates block status to Completed and increments attempt', async () => {
          await service.process({ chainId, block });

          const updatedBlock = await dataSource.manager.findOne(Block, {
            where: { number: block },
          });

          expect(updatedBlock!.status).toBe(BlockStatus.Completed);
          expect(updatedBlock!.attempt).toBe(1);
        });

        it('triggers webhook job', async () => {
          await service.process({ chainId, block });
          const [transaction1, transaction2] = await dataSource.manager.find(
            BlockchainTransaction
          );

          expect(flowProducer.addBulk).toHaveBeenCalledWith([
            {
              name: transaction1.id,
              queueName: TaskQueue.WebhookTransaction,
              data: { id: transaction1.id },
              opts: webhookJobOptions,
              children: [
                {
                  name: transaction1.id,
                  data: { id: transaction1.id },
                  queueName: TaskQueue.VerifyTransaction,
                  opts: {
                    ...verifyTxnJobOptions,
                    delay: 72000,
                  },
                },
              ],
            },
            {
              name: transaction2.id,
              queueName: TaskQueue.WebhookTransaction,
              data: { id: transaction2.id },
              opts: webhookJobOptions,
              children: [
                {
                  name: transaction2.id,
                  data: { id: transaction2.id },
                  queueName: TaskQueue.VerifyTransaction,
                  opts: {
                    ...verifyTxnJobOptions,
                    delay: 72000,
                  },
                },
              ],
            },
          ]);
        });
      });
    });
  });
});
