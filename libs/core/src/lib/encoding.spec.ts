import { encode, decode, Contract, ContractType } from './encoding.js';

describe('encoding', () => {
  describe('encode', () => {
    describe('valid inputs', () => {
      it('encodes contract with all fields', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1234567890abcdef',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('2K3n5tGcKL8bUWvFfg2VBhtXzdsXQfd4JMbei7DiMYmCX8');
      });

      it('encodes contract without 0x prefix', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '1234567890abcdef1234567890abcdef12345678',
          salt: '1234567890abcdef',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('2K3n5tGcKL8bUWvFfg2VBhtXzdsXQfd4JMbei7DiMYmCX8');
      });

      it('encodes contract with minimum valid values', () => {
        const contract: Contract = {
          version: 0,
          chainId: 0,
          type: ContractType.Sweep,
          target: '0x00',
          salt: '0x00',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('111114FzkJ37568tQw');
      });

      it('encodes contract with single-digit salt (padded)', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('2K3n5tGcKL8bUWvFfg2VBhtXzdsXQfd4JMbbfW5R5yzmbv');
      });

      it('encodes contract with maximum version', () => {
        const contract: Contract = {
          version: 255,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1234567890abcdef',
        };
        const encoded = encode(contract);
        expect(encoded).toBe('6mMDDTXX2JuoVLXnZcq6YZMV1TtyrZiPSi5bFxuzwK4dqEn');
      });
    });

    describe('invalid inputs', () => {
      it('throws on invalid address format', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0xinvalid',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          '0xinvalid must be a valid hex string up to 32 bytes'
        );
      });

      it('throws on invalid address - odd-length', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x123',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow();
      });

      it('throws on address too long', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x' + '1'.repeat(65),
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          '0x11111111111111111111111111111111111111111111111111111111111111111 must be a valid hex string up to 32 bytes'
        );
      });

      it('throws on invalid salt format', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0xinvalid',
        };
        expect(() => encode(contract)).toThrow(
          '0xinvalid must be a valid hex string up to 8 bytes'
        );
      });

      it('throws on salt too long', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x' + '1'.repeat(17),
        };
        expect(() => encode(contract)).toThrow(
          '0x11111111111111111 must be a valid hex string up to 8 bytes'
        );
      });

      it('throws on chainId exceeding 32-bit limit', () => {
        const contract: Contract = {
          version: 1,
          chainId: 0x100000000, // 2^32
          type: ContractType.Sweep,
          target: '0x1234567890abcdef',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          'Chain ID must be between 0 and 4294967295'
        );
      });

      it('throws on version exceeding 1-byte limit', () => {
        const contract: Contract = {
          version: 256,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow(
          'Version must be between 0 and 255'
        );
      });

      it('throws on not valid ContractType', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: 2 as ContractType,
          target: '0x1234567890abcdef',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow('Invalid contract type: 2');
      });

      it('throws on type exceeding 1-byte limit', () => {
        const contract: Contract = {
          version: 1,
          chainId: 1,
          type: 256 as ContractType,
          target: '0x1234567890abcdef',
          salt: '0x1234567890abcdef',
        };
        expect(() => encode(contract)).toThrow('Invalid contract type: 256');
      });
    });
  });

  describe('decode', () => {
    describe('valid inputs', () => {
      it('decodes valid encoded string', () => {
        const encoded = '2K3n5tGcKL8bUWvFfg2VBhtXzdsXQfd4JMbei7DiMYmCX8';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          version: 1,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1234567890abcdef',
        });
      });

      it('decodes minimal valid encoded string', () => {
        const encoded = '111114FzkJ37568tQw';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          version: 0,
          chainId: 0,
          type: ContractType.Sweep,
          target: '0x00',
          salt: '0x00',
        });
      });

      it('decodes with maximum version and type values', () => {
        const encoded = '6mMDDTXX2JuoVLXnZcq6YZMV1TtyrZiPSi5bFxuzwK4dqEn';
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          version: 255,
          chainId: 1,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef1234567890abcdef12345678',
          salt: '0x1234567890abcdef',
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
          version: 2,
          chainId: 42,
          type: ContractType.Sweep,
          target: '0xabcdef1234567890abcdef1234567890abcdef12',
          salt: '0x1234567890abcdef',
        };
        const encoded = encode(original);
        const decoded = decode(encoded);
        expect(decoded).toEqual(original);
      });

      it('encodes and decodes with odd-length salt', () => {
        const original: Contract = {
          version: 1,
          chainId: 42,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef',
          salt: '0x1',
        };
        const encoded = encode(original);
        const decoded = decode(encoded);
        expect(decoded).toEqual({
          version: 1,
          chainId: 42,
          type: ContractType.Sweep,
          target: '0x1234567890abcdef',
          salt: '0x01',
        });
      });
    });
  });
});
