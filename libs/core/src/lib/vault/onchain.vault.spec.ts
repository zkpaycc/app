import { computeAddress } from './onchain.vault.js';
import { constructContract } from '../evm/provider.js';
import { ABI } from './contract.js';
import { ContractType, decode, encode, VirtualMachine } from '../encoding.js';

// Mock the constructContract function
jest.mock('../evm/provider.js', () => ({
  constructContract: jest.fn(),
}));

describe('computeAddress', () => {
  describe('valid input', () => {
    const id = encode({
      version: 1,
      chainId: 11155111,
      vm: VirtualMachine.EVM,
      type: ContractType.Sweep,
      target: '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
      salt: '0x01',
    });
    const mockAddress = '0xComputedAddress1234567890abcdef1234567890abcdef';
    let computeForwarderAddress: jest.Mock;

    beforeEach(() => {
      computeForwarderAddress = jest.fn();
      computeForwarderAddress.mockResolvedValue(mockAddress);
      (constructContract as jest.Mock).mockReturnValue({
        computeForwarderAddress,
      });
    });

    it('returns address', async () => {
      const computedAddress = await computeAddress(id);

      expect(constructContract).toHaveBeenCalledWith(
        11155111,
        '0xAC5D1BD2A2b62a2bfdB348b439249FD31C717eee',
        ABI
      );
      expect(computeForwarderAddress).toHaveBeenCalledWith(
        '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
        '0x01'
      );

      expect(computedAddress).toBe(mockAddress);
    });
  });

  describe('invalid inputs', () => {
    describe('invalid ID', () => {
      const id = 'invalidID';

      it('throws error', async () => {
        await expect(computeAddress(id)).rejects.toThrow(
          `${id} having invalid format!`
        );
      });
    });

    describe('version not found', () => {
      const id = encode({
        version: 255,
        chainId: 11155111,
        vm: VirtualMachine.EVM,
        type: ContractType.Sweep,
        target: '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
        salt: '0x01',
      });

      it('throws error', async () => {
        await expect(computeAddress(id)).rejects.toThrow(`${id} is invalid!`);
      });
    });

    describe('chainId not found', () => {
      const id = encode({
        version: 1,
        chainId: 10_000_000,
        vm: VirtualMachine.EVM,
        type: ContractType.Sweep,
        target: '0xa73d0986df65e9aa4d5d1c6aa2912b54c64abf78',
        salt: '0x01',
      });

      it('throws error', async () => {
        await expect(computeAddress(id)).rejects.toThrow(`${id} is invalid!`);
      });
    });
  });
});
