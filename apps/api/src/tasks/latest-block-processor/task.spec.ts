import { faker } from '@faker-js/faker';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { MockProxy, mock } from 'jest-mock-extended';
import { DataSource } from 'typeorm';

import { Block, BlockStatus } from '../../models';

import { blocksToProcessAtOnce, latestBlockGap, LatestBlockProcessor } from '.';
import { ChainQueue } from './chain.queue';
import { EVMProviderFactory } from '../../services/transaction-parser';
import { ethers } from 'ethers';
import { processBlockJobOptions } from '../constants';

describe('LatestBlockProcessor', () => {
  let queue: MockProxy<Queue>;
  let provider: MockProxy<ethers.JsonRpcProvider>;
  let dataSource: DataSource;
  let task: LatestBlockProcessor;

  beforeEach(async () => {
    const chainQueue = mock<ChainQueue>();
    queue = mock<Queue>();
    const factory = mock<EVMProviderFactory>();
    provider = mock<ethers.JsonRpcProvider>();
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Block]),
      ],
      providers: [
        {
          provide: ChainQueue,
          useValue: chainQueue,
        },
        {
          provide: EVMProviderFactory,
          useValue: factory,
        },
        LatestBlockProcessor,
      ],
    }).compile();

    dataSource = module.get<DataSource>(DataSource);
    task = module.get(LatestBlockProcessor);

    chainQueue.getQueue.mockReturnValue(queue);
    factory.issue.mockReturnValue(provider);
  });

  describe('process', () => {
    const networkBlockNumber = 100;
    let job: Job;

    beforeEach(async () => {
      job = {
        id: faker.string.uuid(),
        data: { chainId: 11155111 },
      } as any;

      provider.getBlockNumber.mockResolvedValue(networkBlockNumber);
    });

    describe('not supported network', () => {
      beforeEach(() => {
        job.data.chainId = 0;
      });

      it('does nothing', async () => {
        await task.process(job);

        expect(queue.add).toHaveBeenCalledTimes(0);
        expect(queue.addBulk).toHaveBeenCalledTimes(0);
      });
    });

    describe('there is no data in blocks table', () => {
      it('only processes the latest confirmed block', async () => {
        await task.process(job);
        const actualConfirmedBlockNumber = networkBlockNumber - latestBlockGap; // block gap = 2

        expect(queue.addBulk).toHaveBeenCalledTimes(1);
        expect(queue.addBulk).toHaveBeenCalledWith([
          {
            name: actualConfirmedBlockNumber.toString(),
            data: {
              chainId: job.data.chainId,
              block: actualConfirmedBlockNumber,
            },
            opts: processBlockJobOptions,
          },
        ]);

        expect(
          dataSource.manager.count(Block, {
            where: { number: actualConfirmedBlockNumber },
          })
        ).resolves.toBe(1);
      });
    });

    describe('there are blocks recorded in database', () => {
      const recordedBlockNumber = 50;

      beforeEach(async () => {
        const repository = dataSource.getRepository(Block);
        await repository.save({
          chainId: job.data.chainId,
          number: recordedBlockNumber,
          status: BlockStatus.Completed,
        });
      });

      describe('network block number is smaller than the recorded block number', () => {
        beforeEach(async () => {
          provider.getBlockNumber.mockResolvedValue(recordedBlockNumber);
        });

        it('does not process anything', async () => {
          await task.process(job);

          expect(queue.add).toHaveBeenCalledTimes(0);
          expect(queue.addBulk).toHaveBeenCalledTimes(0);
          // expect to still be 1
          expect(dataSource.manager.count(Block)).resolves.toBe(1);
        });
      });

      describe('network block number is bigger than the recorded block number', () => {
        describe('there is no block confirmations config for given network', () => {
          const expectedTotalBlocksToProcess =
            networkBlockNumber - recordedBlockNumber - latestBlockGap; // block gap = 2

          it('processes from the recorded block to the latest confirmed block (default confirmations config)', async () => {
            await task.process(job);

            expect(queue.addBulk).toHaveBeenCalledTimes(1);
            expect(queue.addBulk).toHaveBeenCalledWith(
              Array.from({ length: expectedTotalBlocksToProcess }, (_, i) => ({
                name: (recordedBlockNumber + i + 1).toString(),
                data: {
                  chainId: job.data.chainId,
                  block: recordedBlockNumber + i + 1,
                },
                opts: processBlockJobOptions,
              }))
            );

            expect(dataSource.manager.count(Block)).resolves.toBe(
              expectedTotalBlocksToProcess + 1
            );
          });
        });

        describe('network block number is far bigger than recorded block number', () => {
          const bigNetworkBlockNumber = 5000;
          const expectedTotalBlocksToProcess = blocksToProcessAtOnce + 1;

          beforeEach(() => {
            provider.getBlockNumber.mockResolvedValue(bigNetworkBlockNumber);
          });

          it('processes 300 blocks from recorded block', async () => {
            await task.process(job);

            expect(queue.addBulk).toHaveBeenCalledTimes(1);
            expect(queue.addBulk).toHaveBeenCalledWith(
              Array.from({ length: expectedTotalBlocksToProcess }, (_, i) => ({
                name: (recordedBlockNumber + i + 1).toString(),
                data: {
                  chainId: job.data.chainId,
                  block: recordedBlockNumber + i + 1,
                },
                opts: processBlockJobOptions,
              }))
            );

            expect(dataSource.manager.count(Block)).resolves.toBe(
              expectedTotalBlocksToProcess + 1
            );
          });
        });
      });
    });
  });
});
