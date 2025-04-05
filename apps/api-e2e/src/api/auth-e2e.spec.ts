import {
  INestApplication,
  ValidationPipe,
  VersioningType,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import axios from 'axios';
import { validateWebhookUrl } from '@app/api/src/utils';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BaseWallet, Wallet } from 'ethers';
import { AuthModule } from '@app/api/src/api/auth';
import { SiweMessage } from 'siwe';

jest.mock('@app/api/src/utils', () => ({
  validateWebhookUrl: jest.fn(),
}));

describe('Auth (e2e)', () => {
  let configService: ConfigService;
  let app: INestApplication;
  let serverUrl: string;

  let requester: BaseWallet;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env.example' }),
        AuthModule,
      ],
    }).compile();

    configService = moduleFixture.get(ConfigService);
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

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-03-28T03:03:03.333Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterEach(async () => {
    jest.clearAllMocks();
    await app.close();
  });

  describe('POST /v1/auth', () => {
    let message: SiweMessage;
    let signature: string;

    beforeEach(async () => {
      const mnemonic = configService.getOrThrow('MNEMONIC_PHRASE');
      requester = Wallet.fromPhrase(mnemonic);

      const domain = 'https://zkpay.cc';
      message = new SiweMessage({
        version: '1',
        chainId: 1,
        domain: domain.replace(/^https?:\/\//, ''),
        uri: domain + '/auth',
        address: requester.address,
        nonce: 'abcdef123',
        issuedAt: new Date().toISOString(),
        expirationTime: new Date(Date.now() + 10_000).toISOString(),
      });

      signature = requester.signMessageSync(message.prepareMessage());
    });
    describe('valid request', () => {
      it('returns authentication token', async () => {
        const request = axios.post(`${serverUrl}/v1/auth`, {
          message: message.prepareMessage(),
          signature,
        });

        await expect(request).resolves.toMatchObject({
          status: 201,
          data: {
            token: `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIweDczOUZDQjI5QTVjOEUxZTdFRDQ4Mjc3NjBiOGM3Y2U5QzFlMmRiREYiLCJpYXQiOjE3NDMxMzA5ODMsImV4cCI6MTc0MzEzMDk5M30.uEnBsXLfmB55QUUHG-ou6CbtOKSu_wnPXM_dit85PJg`,
          },
        });
      });
    });

    describe('address mismatch', () => {
      beforeEach(() => {
        const wallet = Wallet.createRandom();
        signature = wallet.signMessageSync(message.prepareMessage());
      });

      it('rejects with bad request', async () => {
        const request = axios.post(`${serverUrl}/v1/auth`, {
          message: message.prepareMessage(),
          signature,
        });

        await expect(request).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              message: `Signature verification failed: Signature does not match address of the message.`,
            },
          },
        });
      });
    });
  });
});
