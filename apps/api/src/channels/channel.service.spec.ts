import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { faker } from '@faker-js/faker';
import { decode, encode } from '@zkpay/core';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MockProxy, mock } from 'jest-mock-extended';

import { Channel } from '../models/channel.model';
import { ChannelService } from './channel.service';
import { CreateChannelPayload } from './dto/create-channel.payload';
import { ethers } from 'ethers';
import { MAX_BIGSERIAL } from '../constants';
import { BlockscoutAdapterService } from '../adaptors';
import { Queue } from 'bullmq';
import { getQueueToken } from '@nestjs/bullmq';
import { TaskQueue } from '../tasks/constants';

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

  const mockScanResponse = [
    {
      hash: '0xabc123',
      from: faker.finance.ethereumAddress(),
      to: destination,
      value: '5000000',
      timestamp: Date.now(),
    },
    {
      hash: '0xdef456',
      from: faker.finance.ethereumAddress(),
      to: destination,
      value: '2000000',
      timestamp: Date.now(),
    },
  ];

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
        TypeOrmModule.forFeature([Channel]),
      ],
      providers: [
        ChannelService,
        {
          provide: BlockscoutAdapterService,
          useValue: {
            getTransactions: jest.fn().mockResolvedValue(mockScanResponse),
          },
        },
        {
          provide: getQueueToken(TaskQueue.ChannelAddress),
          useValue: channelAddressTaskQueue,
        },
      ],
    }).compile();

    dataSource = module.get(DataSource);
    service = module.get(ChannelService);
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
    });
  });

  describe('get', () => {
    let validId: string;

    beforeEach(async () => {
      validId = await service.create(payload);
    });

    describe('valid inputs', () => {
      it('returns channel data for existing channel with linked transactions', async () => {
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
          tokenAddress: payload.tokenAddress,
          webhookUrl: payload.webhookUrl,
          redirectUrl: payload.redirectUrl,
          referenceId: payload.metadata?.['referenceId'],
        });

        expect(result.id).toEqual(validId);
        expect(result.contractAddress).toEqual(channel?.contractAddress);
        // Verify linked transactions are included
        expect(result.transactions).toEqual(mockScanResponse);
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
        const invalidId = encode({
          chainId,
          target: destination,
          salt: ethers.toBeHex(999), // Non-existent ID
        });

        await expect(service.get(invalidId)).rejects.toThrow(NotFoundException);
      });

      it('throws BadRequestException for invalid salt exceeding MAX_BIGSERIAL', async () => {
        const invalidId = encode({
          chainId,
          target: destination,
          salt: ethers.toBeHex(MAX_BIGSERIAL + 1n), // Exceeds typical bigint serial max
        });

        await expect(service.get(invalidId)).rejects.toThrow(
          BadRequestException
        );
      });

      it("throws NotFoundException when chainId doesn't match", async () => {
        const invalidId = encode({
          chainId: 9999, // Different chainId
          target: destination,
          salt: ethers.toBeHex(1),
        });

        await expect(service.get(invalidId)).rejects.toThrow(NotFoundException);
      });
    });
  });
});
