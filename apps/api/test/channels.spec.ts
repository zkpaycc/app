import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { faker } from '@faker-js/faker';
import axios from 'axios';
import { DataSource } from 'typeorm';
import { ChannelModule } from '../src/channels/channel.module';
import { ConfigModule } from '@nestjs/config';
import { Channel } from '../src/models/channel.model';

describe('Channels (e2e)', () => {
  let dataSource: DataSource;
  let app: INestApplication;
  let serverUrl: string;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        ChannelModule,
      ],
    }).compile();

    dataSource = moduleFixture.get(DataSource);
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    );

    await app.listen(0);
    const address = app.getHttpServer().address();
    serverUrl = `http://localhost:${address.port}`;
  });

  afterEach(async () => {
    await app.close();
  });

  describe('POST /public/channels', () => {
    const payload = {
      chainId: 11155111,
      targetAddress: '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104',
      amount: '10000000',
      tokenAddress: faker.finance.ethereumAddress(),
      webhookUrl: faker.internet.url(),
      redirectUrl: faker.internet.url(),
    };

    describe('valid request', () => {
      it('returns newly created channel id & payment url', async () => {
        const request = axios.post(`${serverUrl}/public/channels`, payload);

        await expect(request).resolves.toMatchObject({
          status: 201,
          data: {
            id: 'AKo2p+9SqO7PDBs2Pdp9jAnhiM0sqUEEAAAAAAAAAAE',
          },
        });

        const [channel] = await dataSource.getRepository(Channel).find();

        expect(channel.chainId).toEqual(payload.chainId);
        expect(channel.targetAddress.toLowerCase()).toEqual(
          payload.targetAddress.toLowerCase()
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
    });

    describe('invalid request', () => {
      describe('network is not supported', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/public/channels`, {
            ...payload,
            chainId: 0,
          });

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
              data: { message: 'Chain 0 is not supported!' },
            },
          });

          const channelCount = await dataSource.getRepository(Channel).count();
          expect(channelCount).toEqual(0);
        });
      });

      describe('invalid address', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/public/channels`, {
            ...payload,
            targetAddress: '0xinvalid',
          });

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
            },
          });

          const channelCount = await dataSource.getRepository(Channel).count();
          expect(channelCount).toEqual(0);
        });
      });
    });
  });
});
