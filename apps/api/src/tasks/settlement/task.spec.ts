import { faker } from '@faker-js/faker';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { MockProxy, mock } from 'jest-mock-extended';
import { DataSource } from 'typeorm';

import {
  BlockchainTransaction,
  Channel,
  SettlementCheckpoint,
} from '../../models';

import { TransactionStatus, Vault } from '@zkpay/core';
import { GetChannelService } from '../../channels';
import { SettlementTask } from './task';
import { VaultFactory } from './vault.factory';
import { ConfigService } from '@nestjs/config';

describe('SettlementTask', () => {
  let dataSource: DataSource;
  let task: SettlementTask;
  let configService: MockProxy<ConfigService>;
  let vault: MockProxy<Vault>;

  beforeEach(async () => {
    configService = mock<ConfigService>();
    vault = mock<Vault>();
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([
          BlockchainTransaction,
          Channel,
          SettlementCheckpoint,
        ]),
      ],
      providers: [
        GetChannelService,
        {
          provide: ConfigService,
          useValue: configService,
        },
        {
          provide: VaultFactory,
          useValue: {
            issue: () => vault,
          },
        },
        SettlementTask,
      ],
    }).compile();

    dataSource = module.get<DataSource>(DataSource);
    task = module.get(SettlementTask);
  });

  describe('process', () => {
    const chainId = 11155111;
    const job: Job = {
      id: faker.string.uuid(),
    } as any;
    let channel1: Channel;
    let channel2: Channel;
    let channel3: Channel;
    let channel4: Channel;

    beforeEach(async () => {
      await dataSource.manager.save(
        Channel,
        Array.from({ length: 4 }, (_, i) => ({
          chainId,
          targetAddress: '0x12',
          contractAddress: `0xabc${i}`,
          metadata: {
            amount: '5000000',
            tokenAddress: '0x78',
            webhookUrl: 'http://merchant.com/webhook',
          },
        }))
      );
      [channel1, channel2, channel3, channel4] = await dataSource.manager.find(
        Channel
      );

      await dataSource.manager.save(BlockchainTransaction, {
        chainId,
        blockNumber: 222,
        hash: '0xabc123',
        channelId: channel1.id,
        from: '0x56',
        to: channel1.contractAddress,
        tokenContractAddress: '0x78',
        amount: '10000000', // more than enough
        status: TransactionStatus.Confirmed,
        timestamp: new Date('2025-01-01T03:03:03.333Z').getTime(),
        createdAt: new Date('2025-01-01T03:03:03.333Z'),
      });
      await dataSource.manager.save(BlockchainTransaction, {
        chainId,
        blockNumber: 222,
        hash: '0xabc456',
        channelId: channel2.id,
        from: '0x56',
        to: channel2.contractAddress,
        tokenContractAddress: '0x78',
        amount: '2000000', // partial
        status: TransactionStatus.Confirmed,
        timestamp: new Date('2025-02-02T03:03:03.333Z').getTime(),
        createdAt: new Date('2025-02-02T03:03:03.333Z'),
      });
      await dataSource.manager.save(BlockchainTransaction, {
        chainId,
        blockNumber: 333,
        hash: '0xabc789',
        channelId: channel3.id,
        from: '0x56',
        to: channel3.contractAddress,
        tokenContractAddress: '0x78',
        amount: '5000000', // received
        status: TransactionStatus.Confirmed,
        timestamp: new Date('2025-03-03T03:03:03.333Z').getTime(),
        createdAt: new Date('2025-03-03T03:03:03.333Z'),
      });
      await dataSource.manager.save(BlockchainTransaction, {
        chainId,
        blockNumber: 444,
        hash: '0xdef101',
        channelId: channel4.id,
        from: '0x56',
        to: channel4.contractAddress,
        tokenContractAddress: '0x78',
        amount: '8000000', // received
        status: TransactionStatus.Confirmed,
        timestamp: new Date('2025-03-10T03:03:03.333Z').getTime(),
        createdAt: new Date('2025-03-10T03:03:03.333Z'),
      });
    });

    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2025-03-28T03:03:03.333Z')); // Set specific date
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    describe('there is existing checkpoint', () => {
      beforeEach(async () => {
        await dataSource.manager.save(SettlementCheckpoint, {
          timestamp: new Date('2025-03-05T03:03:03.333Z'),
        });
      });

      it('settles only for channels having transactions newer than the last checkpoint', async () => {
        await task.process(job);

        expect(vault.sweep).toHaveBeenCalledTimes(1);
        const tokens = ['0x78'];
        expect(vault.sweep).toHaveBeenCalledWith({
          id: '8C2cyifAys8AdJndmrpSP',
          tokens,
        });
      });

      it('saves new checkpoint', async () => {
        await task.process(job);

        const lastCheckPoint = await dataSource.manager
          .createQueryBuilder(SettlementCheckpoint, 'checkpoint')
          .orderBy('checkpoint.timestamp', 'DESC')
          .getOne()
          .then((c) => c?.timestamp);

        expect(lastCheckPoint).toEqual('2025-03-28 03:03:03.333');
      });
    });

    describe('there is no existing checkpoint', () => {
      it('settles for all received channel', async () => {
        await task.process(job);

        expect(vault.batchSweep).toHaveBeenCalledTimes(1);
        expect(vault.batchSweep).toHaveBeenCalledWith(
          [
            { id: '8C2cyifAys8AdJndmrpSL', tokens: ['0x78'] },
            { id: '8C2cyifAys8AdJndmrpSN', tokens: ['0x78'] },
            { id: '8C2cyifAys8AdJndmrpSP', tokens: ['0x78'] },
          ],
          true
        );
      });

      it('saves new checkpoint', async () => {
        await task.process(job);

        const lastCheckPoint = await dataSource.manager
          .createQueryBuilder(SettlementCheckpoint, 'checkpoint')
          .orderBy('checkpoint.timestamp', 'DESC')
          .getOne()
          .then((c) => c?.timestamp);

        expect(lastCheckPoint).toEqual('2025-03-28 03:03:03.333');
      });
    });

    describe('channels having activities more than config batch size', () => {
      beforeEach(() => {
        configService.get.mockReturnValue(2);
      });

      it('settles in batch', async () => {
        await task.process(job);

        expect(vault.batchSweep).toHaveBeenCalledTimes(2);
        expect(vault.batchSweep).toHaveBeenCalledWith(
          [
            { id: '8C2cyifAys8AdJndmrpSL', tokens: ['0x78'] },
            { id: '8C2cyifAys8AdJndmrpSN', tokens: ['0x78'] },
          ],
          true
        );
        expect(vault.batchSweep).toHaveBeenCalledWith(
          [{ id: '8C2cyifAys8AdJndmrpSP', tokens: ['0x78'] }],
          true
        );
      });
    });
  });
});
