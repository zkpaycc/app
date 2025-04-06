import { faker } from '@faker-js/faker';
import { HttpService } from '@nestjs/axios';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { MockProxy, mock } from 'jest-mock-extended';
import { of } from 'rxjs';
import { DataSource } from 'typeorm';

import { BlockchainTransaction, Channel, WebhookRecord } from '../../models';

import { WebhookTransactionTask } from '.';
import { TokenCategory, TransactionStatus } from '@zkpay/core';
import { encode } from '../../api/channels';
import { GetChannelService } from '../../services';
import { ConfigModule } from '@nestjs/config';
import { OperationWalletService } from '../../services/operation-wallet';

describe('WebhookTransactionTask', () => {
  let dataSource: DataSource;
  let httpService: MockProxy<HttpService>;
  let task: WebhookTransactionTask;

  beforeEach(async () => {
    httpService = mock<HttpService>();
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          cache: false,
          isGlobal: true,
          envFilePath: '.env.example',
        }),
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([
          BlockchainTransaction,
          Channel,
          WebhookRecord,
        ]),
      ],
      providers: [
        {
          provide: HttpService,
          useValue: httpService,
        },
        OperationWalletService,
        GetChannelService,
        WebhookTransactionTask,
      ],
    }).compile();

    dataSource = module.get<DataSource>(DataSource);
    task = module.get(WebhookTransactionTask);
  });

  describe('process', () => {
    const chainId = 11155111;
    const job: Job = {
      id: faker.string.uuid(),
      data: {},
    } as any;
    let channel: Channel;
    let transaction: BlockchainTransaction;

    beforeEach(async () => {
      await dataSource.manager.save(Channel, {
        chainId,
        targetAddress: '0x12',
        contractAddress: '0x34',
        metadata: {
          amount: '5000000',
          tokenAddress: '0x78',
          webhookUrl: 'http://merchant.com/webhook',
        },
        createdAt: new Date('2025-03-03T03:03:00.000Z'),
      });
      [channel] = await dataSource.manager.find(Channel);

      await dataSource.manager.save(BlockchainTransaction, {
        chainId,
        blockNumber: 999_999,
        hash: '0xabc123',
        channelId: channel.id,
        from: '0x56',
        to: channel.contractAddress,
        tokenContractAddress: '0x78',
        amount: '5000000',
        timestamp: new Date('2025-03-03T03:03:03.333Z').getTime(),
        status: TransactionStatus.Confirmed,
      });
      [transaction] = await dataSource.manager.find(BlockchainTransaction);

      httpService.post.mockReturnValue(
        of({
          status: 200,
          data: 'OK',
        } as any)
      );
    });

    describe('unable to find coresponding webhook transaction', () => {
      beforeEach(async () => {
        job.data.id = faker.string.uuid();
      });

      it('does nothing', async () => {
        await task.process(job);

        expect(httpService.post).not.toHaveBeenCalled();
        await expect(dataSource.manager.count(WebhookRecord)).resolves.toEqual(
          0
        );
      });
    });

    describe('channel does not have webhookUrl config', () => {
      let anotherTransaction: BlockchainTransaction;

      beforeEach(async () => {
        const otherChannel = await dataSource.manager.save(Channel, {
          chainId,
          targetAddress: faker.finance.ethereumAddress(),
          contractAddress: faker.finance.ethereumAddress(),
        });
        anotherTransaction = await dataSource.manager.save(
          BlockchainTransaction,
          {
            chainId,
            blockNumber: faker.number.int(),
            hash: '0xabc123',
            channelId: otherChannel.id,
            from: faker.finance.ethereumAddress(),
            to: otherChannel.contractAddress,
            tokenContractAddress: faker.finance.ethereumAddress(),
            amount: '5000000',
            timestamp: Date.now(),
            status: TransactionStatus.Confirmed,
          }
        );

        job.data.id = anotherTransaction.id;
      });

      it('does nothing', async () => {
        await task.process(job);

        expect(httpService.post).not.toHaveBeenCalled();
        await expect(dataSource.manager.count(WebhookRecord)).resolves.toEqual(
          0
        );
      });
    });

    describe('valid task', () => {
      beforeEach(async () => {
        job.data.id = transaction.id;
      });

      it('calls registered webhook with expected payload', async () => {
        await task.process(job);

        expect(httpService.post).toHaveBeenCalledWith(
          channel.getWebhookUrl(),
          {
            id: encode(channel),
            amount: '5000000',
            chainId,
            contractAddress: channel.contractAddress,
            createdAt: '2025-03-03T03:03:00.000Z',
            status: 'received',
            targetAddress: channel.targetAddress,
            webhookUrl: channel.getWebhookUrl(),
            tokenAddress: '0x78',
            transactions: [
              {
                block: transaction.blockNumber,
                from: transaction.from,
                to: transaction.to,
                hash: transaction.hash,
                amount: transaction.amount,
                timestamp: transaction.timestamp,
                token: {
                  address: transaction.tokenContractAddress,
                  category: TokenCategory.ERC20,
                },
              },
            ],
          },
          {
            headers: {
              'x-signature':
                '0x32989547a089d52e251aa900f2b8af14a56f37bb781120aa802c02e17e02185965fade985d2c1f59fe4777ffcd2fd78f21f3837f05f55ef00fdcb1719d929e7c1b',
            },
          }
        );
      });

      it('persists webhook response', async () => {
        await task.process(job);

        await expect(dataSource.manager.count(WebhookRecord)).resolves.toEqual(
          1
        );
        const [record] = await dataSource.manager.find(WebhookRecord);
        expect(record.responseStatus).toEqual(200);
        expect(record.responseData).toEqual('"OK"');
        expect(record.referenceId).toEqual(transaction.id);
      });
    });
  });
});
