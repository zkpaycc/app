import { computeForwarderAddress } from './vault.js';

describe('computeForwarderAddress', () => {
  const chainId = 11155111;
  const destination = '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104';
  const salt = 2;

  describe('valid inputs', () => {
    it('computes forwarder address with valid chainId, destination, and salt', () => {
      expect(computeForwarderAddress(chainId, destination, salt)).toBe(
        '0xf7d116B57Ce792C6Fb4CF7D1E6Cee44dFD526b27'
      );
      expect(computeForwarderAddress(chainId, destination, 9)).toBe(
        '0xe033e0E16bb0a3E956D4B2F9A34FBf24cf5F49dC'
      );
    });
  });

  describe('invalid inputs', () => {
    it('throws on invalid chainId', () => {
      expect(() => computeForwarderAddress(-1, destination, salt)).toThrow(
        'Chain -1 is not supported!'
      );
    });

    it('throws on invalid destination format', () => {
      expect(() =>
        computeForwarderAddress(chainId, '0xinvalid', salt)
      ).toThrow();
    });

    it('throws on invalid salt type', () => {
      expect(() => computeForwarderAddress(chainId, destination, -1)).toThrow();
    });
  });
});
