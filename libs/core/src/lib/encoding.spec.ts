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
        expect(encoded).toBe('1113paNPmz5Wj1gP6kGPzhkjjop51LA1MJHc16LDn6');
      });

      it('encodes contract without 0x prefix', () => {
        const contract: Contract = {
          chainId: 1,
          target: '1234567890abcdef1234567890abcdef12345678',
          salt: '1234567890abcdef',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('1113paNPmz5Wj1gP6kGPzhkjjop51LA1MJHc16LDn6');
      });

      it('encodes contract with minimum valid values', () => {
        const contract: Contract = {
          chainId: 0,
          target: '0x00',
          salt: '0x00',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('1111111111111');
      });

      it('encodes contract with single-digit salt (padded)', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('1113paNPmz5Wj1gP6kGPzhkjjop51L9xJh9JjXZnrt');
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
          '0xinvalid must be a valid hex string up to 32 bytes'
        );
      });

      it('throws on invalid address - odd-length', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x123',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow();
      });

      it('throws on address too long', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x' + '1'.repeat(65),
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          '0x11111111111111111111111111111111111111111111111111111111111111111 must be a valid hex string up to 32 bytes'
        );
      });

      it('throws on invalid salt format', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0xinvalid',
        };
        expect(() => encode(contract)).toThrow(
          '0xinvalid must be a valid hex string up to 8 bytes'
        );
      });

      it('throws on salt too long', () => {
        const contract: Contract = {
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x' + '1'.repeat(17),
        };
        expect(() => encode(contract)).toThrow(
          '0x11111111111111111 must be a valid hex string up to 8 bytes'
        );
      });

      it('throws on chainId exceeding 32-bit limit', () => {
        const contract: Contract = {
          chainId: 0x100000000, // 2^32
          target: '0x1234567890abcdef',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow('Chain ID exceeds 32-bit limit');
      });
    });
  });

  describe('decode', () => {
    describe('valid inputs', () => {
      it('decodes valid encoded string', () => {
        const encoded = '1113paNPmz5Wj1gP6kGPzhkjjop51LA1MJHc16LDn6';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          chainId: 1,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1234567890abcdef',
        });
      });

      it('decodes minimal valid encoded string', () => {
        const encoded = '1111111111111';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          chainId: 0,
          target: '0x00',
          salt: '0x00',
        });
      });
    });

    describe('invalid inputs', () => {
      it('throws on too short encoded string', () => {
        const encoded = '11';
        expect(() => decode(encoded)).toThrow('Encoded data too short');
      });

      it('throws on invalid input', () => {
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

      it('encodes and decodes with odd-length salt', () => {
        const original: Contract = {
          chainId: 42,
          target: '0x1234567890abcdef',
          salt: '0x1',
        };
        const encoded = encode(original);
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          chainId: 42,
          target: '0x1234567890abcdef',
          salt: '0x01',
        });
      });
    });
  });
});
