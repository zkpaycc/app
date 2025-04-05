import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { faker } from '@faker-js/faker';
import { decode, TokenCategory, TransactionStatus } from '@zkpay/core';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MockProxy, mock } from 'jest-mock-extended';

import { Channel } from '../../models/channel.model';
import { ChannelService } from './channel.service';
import { CreateChannelPayload } from './dto/create-channel.payload';
import { ethers } from 'ethers';
import { MAX_BIGSERIAL } from '../../constants';
import { Queue } from 'bullmq';
import { getQueueToken } from '@nestjs/bullmq';
import { TaskQueue } from '../../tasks/constants';
import { Block, BlockStatus, BlockchainTransaction } from '../../models';
import { validateWebhookUrl } from '../../utils';
import { GetChannelService } from '../../services';
import { rawEncode } from './utils';
import { StreamService } from '../../services/stream';

jest.mock('../../utils', () => ({
  validateWebhookUrl: jest.fn(),
}));

describe('ChannelService', () => {
  let service: ChannelService;
  let dataSource: DataSource;

  let channelAddressTaskQueue: MockProxy<Queue>;

  const chainId = 11155111;
  const destination = '0xef52a8eecf0c1b363dda7d8c09e188cd2ca94104';
  const payload: CreateChannelPayload = {
    chainId,
    targetAddress: destination,
    amount: '10000000',
    tokenAddress: faker.finance.ethereumAddress(),
    webhookUrl: faker.internet.url(),
    redirectUrl: faker.internet.url(),
    metadata: {
      referenceId: faker.finance.accountName(),
    },
  };

  beforeEach(async () => {
    channelAddressTaskQueue = mock<Queue>();

    const module: TestingModule = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Channel, Block, BlockchainTransaction]),
      ],
      providers: [
        GetChannelService,
        ChannelService,
        {
          provide: getQueueToken(TaskQueue.ChannelAddress),
          useValue: channelAddressTaskQueue,
        },
        {
          provide: StreamService,
          useValue: mock<StreamService>(),
        },
      ],
    }).compile();

    dataSource = module.get(DataSource);
    service = module.get(ChannelService);
    (validateWebhookUrl as jest.Mock).mockResolvedValue(true);
  });

  describe('create', () => {
    describe('valid inputs', () => {
      it('creates channel with provided info and returns its id', async () => {
        const id = await service.create(payload);
        const contract = decode(id);

        expect(contract.chainId).toEqual(chainId);
        expect(contract.target.toLowerCase()).toEqual(
          destination.toLowerCase()
        );
        expect(BigInt(contract.salt)).toEqual(1n);
      });

      it('saves data to database', async () => {
        await service.create(payload);
        const [channel] = await dataSource.getRepository(Channel).find();

        expect(channel.chainId).toEqual(chainId);
        expect(channel.targetAddress.toLowerCase()).toEqual(
          destination.toLowerCase()
        );
        expect(channel.contractAddress).toBeNull(); // expect contract address not to generated yet
        expect(channel.metadata).toMatchObject({
          amount: payload.amount,
          tokenAddress: payload.tokenAddress,
          webhookUrl: payload.webhookUrl,
          redirectUrl: payload.redirectUrl,
          referenceId: payload.metadata?.['referenceId'],
        });
      });

      it('increments salt correctly for multiple channels', async () => {
        const id1 = await service.create(payload);
        // 18 more calls
        // this is required to verify hex passing correctly not the raw number as salt
        for (let i = 0; i < 18; i++) await service.create(payload);
        const id20 = await service.create(payload);

        const contract1 = decode(id1);
        const contract20 = decode(id20);

        expect(BigInt(contract1.salt)).toEqual(1n);
        expect(BigInt(contract20.salt)).toEqual(20n);
      });
    });

    describe('invalid inputs', () => {
      it('throws BadRequestException for invalid chainId', async () => {
        const invalidPayload = { ...payload, chainId: -1 };

        await expect(service.create(invalidPayload)).rejects.toThrow(
          BadRequestException
        );
      });

      it('throws BadRequestException for invalid targetAddress', async () => {
        const invalidPayload = { ...payload, targetAddress: '0xinvalid' };

        await expect(service.create(invalidPayload)).rejects.toThrow(
          BadRequestException
        );
      });

      it('throws BadRequestException for empty targetAddress', async () => {
        const invalidPayload = { ...payload, targetAddress: '' };

        await expect(service.create(invalidPayload)).rejects.toThrow(
          BadRequestException
        );
      });

      it('throws BadRequestException for invalid webhookUrl if present', async () => {
        const invalidUrl = 'invalid';
        const invalidPayload = { ...payload, webhookUrl: invalidUrl };
        (validateWebhookUrl as jest.Mock).mockImplementation((url: string) => {
          if (url == invalidUrl) {
            throw new BadRequestException('Invalid webhook URL');
          }
          return Promise.resolve(true);
        });

        await expect(service.create(invalidPayload)).rejects.toThrow(
          BadRequestException
        );
      });
    });
  });

  describe('get', () => {
    let channel: Channel;
    let validId: string;

    beforeEach(async () => {
      validId = await service.create(payload);
      [channel] = await dataSource.manager.find(Channel);
    });

    describe('valid inputs', () => {
      it('returns channel data for existing channel', async () => {
        const result = await service.get(validId);

        const channel = await dataSource
          .getRepository(Channel)
          .findOne({ where: { id: 1 } });

        expect(result).toMatchObject({
          id: validId,
          chainId,
          targetAddress: destination.toLowerCase(),
          contractAddress: null, // expect contract address not to generated yet
          amount: '10000000',
          status: 'active',
          tokenAddress: payload.tokenAddress,
          webhookUrl: payload.webhookUrl,
          redirectUrl: payload.redirectUrl,
          referenceId: payload.metadata?.['referenceId'],
        });

        expect(result.contractAddress).toEqual(channel?.contractAddress);
      });

      describe('channel has some incoming transactions (native and requested tokens), however received token does not match the requested amount', () => {
        const fromAddress = faker.finance.ethereumAddress();
        const channelPaymentAddress = faker.finance.ethereumAddress();

        beforeEach(async () => {
          await dataSource.manager.update(
            Channel,
            {},
            { contractAddress: channelPaymentAddress }
          );

          const block = dataSource.manager.create(Block, {
            number: 7962650,
            chainId: payload.chainId,
            status: BlockStatus.Completed,
          });
          const transactions = dataSource.manager.create(
            BlockchainTransaction,
            [
              {
                chainId: payload.chainId,
                blockNumber: block.number,
                hash: '0xabc123',
                channelId: channel.id,
                from: fromAddress,
                to: channelPaymentAddress,
                tokenContractAddress: payload.tokenAddress,
                amount: '5000000',
                timestamp: Date.now(),
                status: TransactionStatus.Confirmed,
              },
              {
                chainId: payload.chainId,
                blockNumber: block.number,
                hash: '0xdef456',
                channelId: channel.id,
                from: fromAddress,
                to: channelPaymentAddress,
                amount: '8000000',
                timestamp: Date.now(),
                status: TransactionStatus.Pending,
              },
            ]
          );
          await dataSource.manager.save(block);
          await dataSource.manager.save(transactions);
        });

        it('returns channel with partial status & link transactions', async () => {
          const result = await service.get(validId);

          expect(result.status).toEqual('partial');
          expect(result.transactions).toMatchObject([
            {
              block: 7962650,
              hash: '0xabc123',
              from: fromAddress,
              to: channelPaymentAddress,
              amount: '5000000',
              token: {
                address: payload.tokenAddress,
                category: TokenCategory.ERC20,
              },
            },
            {
              block: 7962650,
              hash: '0xdef456',
              from: fromAddress,
              to: channelPaymentAddress,
              amount: '8000000',
              token: {
                address: null,
                category: TokenCategory.Native,
              },
            },
          ]);
        });
      });

      describe('The channel has incoming transactions that fully cover the requested amount', () => {
        const fromAddress = faker.finance.ethereumAddress();
        const channelPaymentAddress = faker.finance.ethereumAddress();

        beforeEach(async () => {
          await dataSource.manager.update(
            Channel,
            {},
            { contractAddress: channelPaymentAddress }
          );

          const block = dataSource.manager.create(Block, {
            number: 7962650,
            chainId: payload.chainId,
            status: BlockStatus.Completed,
          });
          const transactions = dataSource.manager.create(
            BlockchainTransaction,
            [
              {
                chainId: payload.chainId,
                blockNumber: block.number,
                hash: '0xabc123',
                channelId: channel.id,
                from: fromAddress,
                to: channelPaymentAddress,
                tokenContractAddress: payload.tokenAddress,
                amount: '10000000',
                timestamp: Date.now(),
                status: TransactionStatus.Confirmed,
              },
            ]
          );
          await dataSource.manager.save(block);
          await dataSource.manager.save(transactions);
        });

        it('returns channel with received status & link transactions ', async () => {
          const result = await service.get(validId);

          expect(result.status).toEqual('received');
          expect(result.transactions).toMatchObject([
            {
              block: 7962650,
              hash: '0xabc123',
              from: fromAddress,
              to: channelPaymentAddress,
              amount: '10000000',
              token: {
                address: payload.tokenAddress,
                category: TokenCategory.ERC20,
              },
            },
          ]);
        });
      });

      describe('channel does not have address yet', () => {
        it('enqueues address generation task ', async () => {
          await service.get(validId);

          expect(channelAddressTaskQueue.add).toHaveBeenCalledTimes(1);
          expect(channelAddressTaskQueue.add).toHaveBeenCalledWith(
            validId,
            {
              id: validId,
            },
            expect.anything()
          );
        });
      });

      describe('channel already has address', () => {
        beforeEach(async () => {
          // update all channel
          await dataSource.manager.update(
            Channel,
            {},
            { contractAddress: faker.finance.ethereumAddress() }
          );
        });

        it('enqueues address generation task ', async () => {
          await service.get(validId);

          expect(channelAddressTaskQueue.add).not.toHaveBeenCalled();
        });
      });
    });

    describe('invalid inputs', () => {
      it('throws NotFoundException for non-existent channel', async () => {
        const invalidId = rawEncode({
          chainId,
          target: destination,
          salt: ethers.toBeHex(999), // Non-existent ID
        });

        await expect(service.get(invalidId)).rejects.toThrow(NotFoundException);
      });

      it('throws BadRequestException for invalid salt exceeding MAX_BIGSERIAL', async () => {
        const invalidId = rawEncode({
          chainId,
          target: destination,
          salt: ethers.toBeHex(MAX_BIGSERIAL + 1n), // Exceeds typical bigint serial max
        });

        await expect(service.get(invalidId)).rejects.toThrow(
          BadRequestException
        );
      });

      it("throws NotFoundException when chainId doesn't match", async () => {
        const invalidId = rawEncode({
          chainId: 9999, // Different chainId
          target: destination,
          salt: ethers.toBeHex(1),
        });

        await expect(service.get(invalidId)).rejects.toThrow(NotFoundException);
      });
    });
  });
});
