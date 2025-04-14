import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
  VersioningType,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { faker } from '@faker-js/faker';
import axios from 'axios';
import { DataSource } from 'typeorm';
import * as qs from 'qs';
import {
  ChannelController,
  ChannelService,
  encode,
  placeholderIdOnURL,
  rawEncode,
} from '@app/api/src/api/channels';
import { GetChannelService } from '@app/api/src/services';
import { validateWebhookUrl } from '@app/api/src/utils';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  Channel,
  Block,
  BlockchainTransaction,
  BlockStatus,
} from '@app/api/src/models';
import { BaseWallet, ethers, Wallet } from 'ethers';
import {
  ChannelPaymentStatus,
  TokenCategory,
  TransactionStatus,
  evmConfig,
} from '@zkpay/core';
import { getQueueToken } from '@nestjs/bullmq';
import { TaskQueue } from '@app/api/src/tasks/constants';
import { Queue } from 'bullmq';
import { MockProxy, mock } from 'jest-mock-extended';
import { StreamService } from '@app/api/src/services/stream';
import { AuthModule } from '@app/api/src/api/auth';
import { AuthService } from '@app/api/src/api/auth';
import { SiweMessage } from 'siwe';

jest.mock('@app/api/src/utils', () => ({
  validateWebhookUrl: jest.fn(),
}));

describe('Channels (e2e)', () => {
  let dataSource: DataSource;
  let configService: ConfigService;
  let authService: AuthService;
  let app: INestApplication;
  let serverUrl: string;

  let requester: BaseWallet;
  let authorization: string;

  let channelAddressTaskQueue: MockProxy<Queue>;

  const referenceId = faker.string.uuid();
  const payload = {
    chainId: 11155111,
    targetAddress: '0xef52a8eecf0c1b363dda7d8c09e188cd2ca94104',
    amount: '10000000',
    tokenAddress: faker.finance.ethereumAddress(),
    webhookUrl: faker.internet.url(),
    redirectUrl: `https://merchant.com/payment/${placeholderIdOnURL}/success`,
    metadata: {
      referenceId: referenceId,
      title: 'Test Payment',
      description: 'Test Payment Description',
    },
  };

  beforeEach(async () => {
    channelAddressTaskQueue = mock<Queue>();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env.example' }),
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          autoLoadEntities: true,
          synchronize: true,
        }),
        TypeOrmModule.forFeature([Channel, Block, BlockchainTransaction]),
        AuthModule,
      ],
      controllers: [ChannelController],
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

    configService = moduleFixture.get(ConfigService);
    dataSource = moduleFixture.get(DataSource);
    authService = moduleFixture.get(AuthService);
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    );
    app.enableVersioning({
      type: VersioningType.URI,
    });

    await app.listen(0);
    const address = app.getHttpServer().address();
    serverUrl = `http://localhost:${address.port}`;
    (validateWebhookUrl as jest.Mock).mockResolvedValue(true);
  });

  beforeEach(async () => {
    const mnemonic = configService.getOrThrow('MNEMONIC_PHRASE');
    requester = Wallet.fromPhrase(mnemonic);

    const domain = 'https://zkpay.cc';
    const message = new SiweMessage({
      version: '1',
      chainId: payload.chainId,
      domain: domain.replace(/^https?:\/\//, ''),
      uri: domain + '/auth',
      address: requester.address,
      nonce: Math.random().toString(36).substring(2, 15),
      issuedAt: new Date().toISOString(),
      expirationTime: new Date(Date.now() + 10_000).toISOString(),
    });

    const signature = requester.signMessageSync(message.prepareMessage());
    const { token } = await authService.verifySiweAndGenerateToken(
      message.prepareMessage(),
      signature
    );
    authorization = token;
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await app.close();
  });

  describe('POST /v1/channels', () => {
    describe('valid request', () => {
      it('returns newly created channel id & payment url', async () => {
        const request = axios.post(`${serverUrl}/v1/channels`, payload);

        await expect(request).resolves.toMatchObject({
          status: 201,
          data: {
            id: '6oyWE4vmpBdrPsvacg6QAvrX2ZDSwAZvWJ6Mri6z28ohno2',
          },
        });

        const [channel] = await dataSource.getRepository(Channel).find();

        expect(channel.chainId).toEqual(payload.chainId);
        expect(channel.targetAddress.toLowerCase()).toEqual(
          payload.targetAddress.toLowerCase()
        );
        expect(channel.contractAddress).toBeNull(); // expect contract address not to generated yet
        expect(channel.metadata).toMatchObject({
          amount: payload.amount,
          tokenAddress: payload.tokenAddress,
          webhookUrl: payload.webhookUrl,
          redirectUrl: payload.redirectUrl,
          referenceId,
          title: payload.metadata.title,
          description: payload.metadata.description,
        });

        expect(channel.creatorAddress).toBeNull(); // should not assign creatorAddress in this case, ever!
      });

      describe('create with authentication token', () => {
        describe('token is expired', () => {
          beforeEach(() => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date(Date.now() + 50_000)); // message expired at this point
          });

          afterEach(() => {
            jest.useRealTimers();
          });

          it('rejects with unauthorized request', async () => {
            const request = axios.post(`${serverUrl}/v1/channels`, payload, {
              headers: { authorization },
            });

            await expect(request).rejects.toMatchObject({
              response: {
                status: 401,
                data: {
                  message: `Unauthorized`,
                },
              },
            });

            const channelCount = await dataSource
              .getRepository(Channel)
              .count();
            expect(channelCount).toEqual(0);
          });
        });

        describe('token is valid', () => {
          it('returns newly created channel id & payment url', async () => {
            const request = axios.post(`${serverUrl}/v1/channels`, payload, {
              headers: { authorization },
            });

            await expect(request).resolves.toMatchObject({
              status: 201,
              data: {
                id: '6oyWE4vmpBdrPsvacg6QAvrX2ZDSwAZvWJ6Mri6z28ohno2',
              },
            });

            const [channel] = await dataSource.getRepository(Channel).find();

            expect(channel.chainId).toEqual(payload.chainId);
            expect(channel.targetAddress.toLowerCase()).toEqual(
              payload.targetAddress.toLowerCase()
            );
            expect(channel.contractAddress).toBeNull(); // expect contract address not to generated yet
            expect(channel.metadata).toMatchObject({
              amount: payload.amount,
              tokenAddress: payload.tokenAddress,
              webhookUrl: payload.webhookUrl,
              redirectUrl: payload.redirectUrl,
            });
            expect(channel.creatorAddress).toEqual(requester.address); // expect creator to set.
          });
        });
      });
    });

    describe('invalid request', () => {
      describe('attach requester into payload', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
            ...payload,
            requester: faker.finance.ethereumAddress(),
          });

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
              data: {
                message: `"requester" is not allowed!`,
              },
            },
          });

          const channelCount = await dataSource.getRepository(Channel).count();
          expect(channelCount).toEqual(0);
        });
      });

      describe('network is not supported', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
            ...payload,
            chainId: 0,
          });

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
              data: {
                message: `Chain 0 is not in the supported list: ${evmConfig.chains.map(
                  (c) => c.chainId
                )}!`,
              },
            },
          });

          const channelCount = await dataSource.getRepository(Channel).count();
          expect(channelCount).toEqual(0);
        });
      });

      describe('invalid address', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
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

      describe('empty amount', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
            ...payload,
            amount: '',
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

      describe('invalid amount number', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
            ...payload,
            amount: '99.99',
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

      describe('invalid webhookUrl', () => {
        const invalidUrl = 'https://invalid.com/test.pdf';

        beforeEach(() => {
          (validateWebhookUrl as jest.Mock).mockImplementation(
            (url: string) => {
              if (url == invalidUrl) {
                throw new BadRequestException('Invalid webhook URL');
              }
              return Promise.resolve(true);
            }
          );
        });

        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
            ...payload,
            webhookUrl: invalidUrl,
          });

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
              data: { message: 'Invalid webhook URL' },
            },
          });

          const channelCount = await dataSource.getRepository(Channel).count();
          expect(channelCount).toEqual(0);
        });
      });

      describe('redirectUrl does not contains placeholder for id', () => {
        it('rejects with bad request', async () => {
          const request = axios.post(`${serverUrl}/v1/channels`, {
            ...payload,
            redirectUrl: faker.internet.url(),
          });

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
              data: {
                message: [
                  'redirectUrl must contain "ZKPAY-ID-PLACEHOLDER" for proper payment ID substitution',
                ],
              },
            },
          });

          const channelCount = await dataSource.getRepository(Channel).count();
          expect(channelCount).toEqual(0);
        });
      });
    });
  });

  describe('GET /v1/channels', () => {
    let queryString: string;
    let channel1: Channel;
    let channel2: Channel;
    let channel3: Channel;

    beforeEach(async () => {
      // Given there are 3 channels created
      // 1st: anonymous creator
      await axios.post(`${serverUrl}/v1/channels`, payload);
      // 2nd: creator = requester
      await axios.post(`${serverUrl}/v1/channels`, payload, {
        headers: { authorization },
      });
      // 3rd: creator = requester
      await axios.post(`${serverUrl}/v1/channels`, payload, {
        headers: { authorization },
      });

      [channel1, channel2, channel3] = await dataSource.manager.find(Channel);

      // fixed creation time for testing
      dataSource.manager.update(
        Channel,
        { id: channel2.id },
        { createdAt: new Date('2025-03-02T03:03:03.333Z') }
      );
      dataSource.manager.update(
        Channel,
        { id: channel3.id },
        { createdAt: new Date('2025-03-03T03:03:03.333Z') }
      );

      const query = { limit: 10 };
      queryString = qs.stringify(query, {
        arrayFormat: 'indices',
        encode: false,
      });
    });

    describe('no valid authentication token', () => {
      it('rejects with unauthorized request', async () => {
        const request = axios.get(`${serverUrl}/v1/channels?${queryString}`);

        await expect(request).rejects.toMatchObject({
          response: {
            status: 401,
            data: {
              message: `Unauthorized`,
            },
          },
        });
      });
    });

    describe('valid authentication token', () => {
      it('returns query channels created by requester', async () => {
        const request = axios.get(`${serverUrl}/v1/channels?${queryString}`, {
          headers: { authorization },
        });

        await expect(request).resolves.toMatchObject({
          status: 200,
          data: {
            items: [
              {
                id: encode(channel3),
                chainId: payload.chainId,
                targetAddress: payload.targetAddress,
                contractAddress: channel3.contractAddress,
                amount: payload.amount,
                status: ChannelPaymentStatus.Active,
                tokenAddress: payload.tokenAddress,
                webhookUrl: payload.webhookUrl,
                redirectUrl: `https://merchant.com/payment/${encode(
                  channel3
                )}/success`,
                referenceId,
                transactions: [],
                metadata: {
                  title: payload.metadata.title,
                  description: payload.metadata.description,
                },
              },
              {
                id: encode(channel2),
                chainId: payload.chainId,
                targetAddress: payload.targetAddress,
                contractAddress: channel2.contractAddress,
                amount: payload.amount,
                status: ChannelPaymentStatus.Active,
                tokenAddress: payload.tokenAddress,
                webhookUrl: payload.webhookUrl,
                redirectUrl: `https://merchant.com/payment/${encode(
                  channel2
                )}/success`,
                referenceId,
                transactions: [],
                metadata: {
                  title: payload.metadata.title,
                  description: payload.metadata.description,
                },
              },
            ],
          },
        });
      });

      it('returns channels created by the requester, ordered by creation time in descending order', async () => {
        const {
          data: { items },
        } = await axios.get(`${serverUrl}/v1/channels?${queryString}`, {
          headers: { authorization },
        });

        expect(items[0].id).toEqual(encode(channel3));
        expect(items[1].id).toEqual(encode(channel2));
      });

      describe('order ASC', () => {
        beforeEach(() => {
          const query = { limit: 10, order: 'ASC' };
          queryString = qs.stringify(query, {
            arrayFormat: 'indices',
            encode: false,
          });
        });

        it('returns channels created by the requester, ordered by creation time in ascending order', async () => {
          const {
            data: { items },
          } = await axios.get(`${serverUrl}/v1/channels?${queryString}`, {
            headers: { authorization },
          });

          expect(items[0].id).toEqual(encode(channel2));
          expect(items[1].id).toEqual(encode(channel3));
        });
      });
    });
  });

  describe('GET /v1/channels/:id', () => {
    let createdChannelId: string;
    let createdChannel: Channel;

    beforeEach(async () => {
      const response = await axios.post(`${serverUrl}/v1/channels`, payload);
      createdChannelId = response.data.id;

      [createdChannel] = await dataSource.getRepository(Channel).find();
    });

    describe('valid request', () => {
      it('returns channel details', async () => {
        const request = axios.get(
          `${serverUrl}/v1/channels/${createdChannelId}`
        );

        await expect(request).resolves.toMatchObject({
          status: 200,
          data: {
            id: createdChannelId,
            chainId: payload.chainId,
            targetAddress: payload.targetAddress,
            contractAddress: createdChannel.contractAddress,
            amount: payload.amount,
            tokenAddress: payload.tokenAddress,
            webhookUrl: payload.webhookUrl,
            redirectUrl: `https://merchant.com/payment/${createdChannelId}/success`,
            referenceId,
            status: ChannelPaymentStatus.Active,
            transactions: [],
            metadata: {
              title: payload.metadata.title,
              description: payload.metadata.description,
            },
          },
        });
      });

      describe('channel has some incomming transactions', () => {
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
                channelId: createdChannel.id,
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
                channelId: createdChannel.id,
                from: fromAddress,
                to: channelPaymentAddress,
                tokenContractAddress: payload.tokenAddress,
                amount: '2000000',
                timestamp: Date.now(),
                status: TransactionStatus.Pending,
              },
            ]
          );
          await dataSource.manager.save(block);
          await dataSource.manager.save(transactions);
        });

        it('returns channel data with linked transactions ', async () => {
          const request = axios.get(
            `${serverUrl}/v1/channels/${createdChannelId}`
          );

          await expect(request).resolves.toMatchObject({
            status: 200,
            data: {
              transactions: [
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
                  amount: '2000000',
                  token: {
                    address: payload.tokenAddress,
                    category: TokenCategory.ERC20,
                  },
                },
              ],
            },
          });
        });
      });
    });

    describe('invalid request', () => {
      describe('invalid channel id format', () => {
        it('rejects with not found request', async () => {
          const invalidId = 'invalid-id';

          const request = axios.get(`${serverUrl}/v1/channels/${invalidId}`);

          await expect(request).rejects.toMatchObject({
            response: {
              status: 404,
              data: { message: `Channel ${invalidId} is invalid` },
            },
          });
        });
      });

      describe('non-existent channel', () => {
        it('rejects with not found', async () => {
          // Create a valid-looking ID with different parameters
          const differentId = rawEncode({
            chainId: 11155111,
            target: '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104',
            salt: ethers.toBeHex(999999), // Non-existent ID
          });

          const request = axios.get(`${serverUrl}/v1/channels/${differentId}`);

          await expect(request).rejects.toMatchObject({
            response: {
              status: 404,
              data: { message: `Channel ${differentId} not found!` },
            },
          });
        });
      });

      describe('salt exceeds MAX_BIGSERIAL', () => {
        it('rejects with bad request', async () => {
          const bigSaltId = rawEncode({
            chainId: 11155111,
            target: '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104',
            salt: ethers.toBeHex(BigInt('9223372036854775808')),
          });

          const request = axios.get(`${serverUrl}/v1/channels/${bigSaltId}`);

          await expect(request).rejects.toMatchObject({
            response: {
              status: 400,
              data: { message: `Channel ${bigSaltId} is invalid` },
            },
          });
        });
      });

      describe('mismatched channel parameters', () => {
        it('rejects with not found when chainId differs', async () => {
          const differentChainId = rawEncode({
            chainId: 1, // Different chainId
            target: '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104',
            salt: ethers.toBeHex(createdChannel.id),
          });

          const request = axios.get(
            `${serverUrl}/v1/channels/${differentChainId}`
          );

          await expect(request).rejects.toMatchObject({
            response: {
              status: 404,
              data: { message: `Channel ${differentChainId} not found!` },
            },
          });
        });
      });
    });
  });
});
