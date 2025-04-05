import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { SiweMessage } from 'siwe';
import { mock, MockProxy } from 'jest-mock-extended';
import { BaseWallet, Wallet } from 'ethers';

import { AuthService } from './auth.service';

describe('AuthService', () => {
  let configService: MockProxy<ConfigService>;
  let jwtService: MockProxy<JwtService>;
  let service: AuthService;
  let wallet: BaseWallet;

  beforeAll(() => {
    wallet = Wallet.createRandom();
  });

  beforeEach(() => {
    configService = mock<ConfigService>();
    jwtService = mock<JwtService>();
    service = new AuthService(configService, jwtService);

    jwtService.sign.mockReturnValue('generated.jwt.token');
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-03-28T03:03:03.333Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('verifySiweAndGenerateToken', () => {
    const createValidMessage = (expirationTime?: string) => {
      const baseMessage = {
        domain: 'example.com',
        address: wallet.address,
        statement: 'Test statement',
        uri: 'https://example.com/login',
        version: '1',
        chainId: 1,
        nonce: '32891756',
        issuedAt: new Date().toISOString(),
      };

      return new SiweMessage({
        ...baseMessage,
        ...(expirationTime && { expirationTime }),
      }).prepareMessage();
    };

    it('should throw error for invalid SIWE message', async () => {
      await expect(
        service.verifySiweAndGenerateToken('invalid message', '0x')
      ).rejects.toThrow('Invalid SIWE message');
    });

    it('should throw error for expired message', async () => {
      const expiredMessage = createValidMessage('2020-01-01T00:00:00Z');
      await expect(
        service.verifySiweAndGenerateToken(expiredMessage, '0x')
      ).rejects.toThrow('Cannot set expiration time in the past');
    });

    it('should return token when verification succeeds', async () => {
      const validMessage = createValidMessage();
      const signature = await wallet.signMessage(validMessage);

      const result = await service.verifySiweAndGenerateToken(
        validMessage,
        signature
      );

      expect(result.token).toBe('generated.jwt.token');
      expect(result.expiresIn).toBeGreaterThan(0);
      expect(jwtService.sign).toHaveBeenCalledWith(
        { sub: wallet.address },
        { expiresIn: 86400 } // Default 1 day expiry
      );
    });

    it('should throw error for invalid signature', async () => {
      const validMessage = createValidMessage();
      await expect(
        service.verifySiweAndGenerateToken(validMessage, '0xinvalid')
      ).rejects.toThrow('Signature verification failed');
    });

    it('should throw error for address mismatch', async () => {
      const otherWallet = Wallet.createRandom();
      const validMessage = createValidMessage();
      // Sign with different wallet
      const signature = await otherWallet.signMessage(validMessage);

      await expect(
        service.verifySiweAndGenerateToken(validMessage, signature)
      ).rejects.toThrow(
        'Signature verification failed: Signature does not match address of the message'
      );
    });

    it('should respect MAX_JWT_EXPIRY config when expiration is too long', async () => {
      configService.get.mockReturnValue(7200); // 2 hours max
      const longExpiration = new Date(Date.now() + 86400 * 1000).toISOString(); // 1 day
      const validMessage = createValidMessage(longExpiration);
      const signature = await wallet.signMessage(validMessage);

      await service.verifySiweAndGenerateToken(validMessage, signature);
      expect(jwtService.sign).toHaveBeenCalledWith(
        { sub: wallet.address },
        { expiresIn: 7200 }
      );
    });

    it('should use message expiration when shorter than MAX_JWT_EXPIRY', async () => {
      configService.get.mockReturnValue(86400); // 1 day max
      const shortExpiration = new Date(Date.now() + 3600 * 1000).toISOString(); // 1 hour
      const validMessage = createValidMessage(shortExpiration);
      const signature = await wallet.signMessage(validMessage);

      await service.verifySiweAndGenerateToken(validMessage, signature);
      expect(jwtService.sign).toHaveBeenCalledWith(
        { sub: wallet.address },
        { expiresIn: 3600 }
      );
    });

    it('should use default expiration when no expiration in message', async () => {
      const validMessage = createValidMessage(); // No expiration
      const signature = await wallet.signMessage(validMessage);

      await service.verifySiweAndGenerateToken(validMessage, signature);
      expect(jwtService.sign).toHaveBeenCalledWith(
        { sub: wallet.address },
        { expiresIn: 86400 }
      );
    });
  });
});
