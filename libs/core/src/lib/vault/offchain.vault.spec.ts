import { computeForwarderAddress } from './offchain.vault.js';

describe('computeForwarderAddress', () => {
  const chainId = 11155111;
  const destination = '0xEf52a8eECF0c1B363dda7d8c09e188cD2CA94104';
  const salt = 2;

  describe('valid inputs', () => {
    it('computes forwarder address with valid chainId, destination, and salt', () => {
      expect(computeForwarderAddress(chainId, destination, salt)).toBe(
        '0x8f78dAFD0561F361Ad6aFD09ffff5a7bF77dEB04'
      );
      expect(computeForwarderAddress(chainId, destination, 9)).toBe(
        '0x15f08C9F83ea0cD2bc4464cbFcF724BB82c10326'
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
