import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { faker } from '@faker-js/faker';
import { decode } from '@zkpay/core';
import { BadRequestException } from '@nestjs/common';

import { Channel } from '../models/channel.model';
import { ChannelService } from './channel.service';
import { CreateChannelPayload } from './dto/create-channel.payload';

describe('ChannelService', () => {
  let service: ChannelService;
  let dataSource: DataSource;

  beforeEach(async () => {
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
      providers: [ChannelService],
    }).compile();

    dataSource = module.get(DataSource);
    service = module.get(ChannelService);
  });

  describe('create', () => {
    const chainId = 11155111;
    const destination = '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104';
    const payload: CreateChannelPayload = {
      chainId,
      targetAddress: destination,
      amount: '10000000',
      tokenAddress: faker.finance.ethereumAddress(),
      webhookUrl: faker.internet.url(),
      redirectUrl: faker.internet.url(),
    };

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

      it('saves data to database with correct contract address', async () => {
        await service.create(payload);
        const [channel] = await dataSource.getRepository(Channel).find();

        expect(channel.chainId).toEqual(chainId);
        expect(channel.targetAddress.toLowerCase()).toEqual(
          destination.toLowerCase()
        );
        expect(channel.contractAddress).toEqual(
          '0xF4C73EEe3b9689273F96dC9fc0005fb790DD8781'
        );
        expect(channel.metadata).toMatchObject({
          amount: payload.amount,
          tokenAddress: payload.tokenAddress,
          webhookUrl: payload.webhookUrl,
          redirectUrl: payload.redirectUrl,
        });
      });

      it('increments salt correctly for multiple channels', async () => {
        const id1 = await service.create(payload);
        const id2 = await service.create(payload);

        const contract1 = decode(id1);
        const contract2 = decode(id2);

        expect(BigInt(contract1.salt)).toEqual(1n);
        expect(BigInt(contract2.salt)).toEqual(2n);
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
});
