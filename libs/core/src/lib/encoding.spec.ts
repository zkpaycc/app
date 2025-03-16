import { encode, decode, Contract } from './encoding.js';

describe('encoding', () => {
  describe('encode', () => {
    describe('valid inputs', () => {
      it('encodes contract with 0x prefixed address and salt', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1234567890abcdef',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('AAAAARI0VniQq83vEjRWeJCrze8SNFZ4EjRWeJCrze8');
      });

      it('encodes contract without 0x prefix', () => {
        const contract: Contract = {
          chainId: 1,
          target: '1234567890abcdef1234567890abcdef12345678',
          salt: '1234567890abcdef',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('AAAAARI0VniQq83vEjRWeJCrze8SNFZ4EjRWeJCrze8');
      });

      it('encodes contract with minimum valid values', () => {
        const contract: Contract = {
          chainId: 0,
          target: '0x0',
          salt: '0x0',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('AAAAAAAAAAAAAAAA');
      });
    });

    describe('invalid inputs', () => {
      it('throws on invalid address format', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0xinvalid',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          '0xinvalid must be a hexadecimal string up to 32 bytes'
        );
      });

      it('throws on address too long', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x' + '1'.repeat(65),
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          '0x11111111111111111111111111111111111111111111111111111111111111111 must be a hexadecimal string up to 32 bytes'
        );
      });

      it('throws on invalid salt format', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0xinvalid',
        };
        expect(() => encode(contract)).toThrow(
          '0xinvalid must be a hexadecimal string up to 8 bytes'
        );
      });

      it('throws on salt too long', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x' + '1'.repeat(17),
        };
        expect(() => encode(contract)).toThrow(
          '0x11111111111111111 must be a hexadecimal string up to 8 bytes'
        );
      });
    });
  });

  describe('decode', () => {
    describe('valid inputs', () => {
      it('decodes valid encoded string', () => {
        const encoded = 'AAAAARESVniQqfPSE0VniQqfPSEjQ';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          chainId: 1,
          target: '0x1112567890a9f3d213',
          salt: '0x4567890a9f3d2123',
        });
      });

      it('decodes minimal valid encoded string', () => {
        const encoded = 'AAAAAAAAAAAAAAAA';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          chainId: 0,
          target: '0x0',
          salt: '0x0',
        });
      });
    });

    describe('invalid inputs', () => {
      it('throws on too short encoded string', () => {
        const encoded = 'AA';
        expect(() => decode(encoded)).toThrow(
          'Invalid encoded data: too short to contain chainId and salt'
        );
      });

      it('throws on invalid base64 string', () => {
        const encoded = 'invalid!!';
        expect(() => decode(encoded)).toThrow();
      });
    });

    describe('round trip', () => {
      it('encodes and decodes back to original', () => {
        const original: Contract = {
          chainId: 42,
          target: '0xabcdef1234567890abcdef1234567890abcdef12',
          salt: '0x1234567890abcdef',
        };
        const encoded = encode(original);
        const decoded = decode(encoded);
        expect(decoded).toEqual(original);
      });
    });
  });
});
