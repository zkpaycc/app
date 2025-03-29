import { Signer, ethers } from 'ethers';
import { MockProxy, mock } from 'jest-mock-extended';
import { Vault } from './vault.js';
import { constructContract, getProvider } from '../evm/provider.js';
import { decode } from '../encoding.js';
import { getChainConfigOrThrow } from '../config/index.js';

// Mock external dependencies
jest.mock('../evm/provider.js');
jest.mock('../config/index.js');
jest.mock('../encoding.js');

describe('Vault', () => {
  let mockSigner: MockProxy<Signer>;
  let mockProvider: MockProxy<ethers.JsonRpcProvider>;
  let mockVaultContract: MockProxy<ethers.Contract>;
  let mockTokenContract: MockProxy<ethers.Contract>;

  // Constants
  const testChainId = 1;
  const testId = 'encodedId123';
  const testTarget = '0xTargetAddress';
  const testSalt = '0xSalt';
  const testToken = '0xTokenAddress';
  const testVaultAddress = '0xVaultAddress';

  beforeEach(() => {
    jest.clearAllMocks();

    mockSigner = mock<Signer>();
    mockProvider = mock<ethers.JsonRpcProvider>();
    mockVaultContract = mock<ethers.Contract>();
    mockTokenContract = mock<ethers.Contract>();

    // Setup provider mock
    mockProvider.getBalance.mockResolvedValue(100n);

    // Setup Vault contract mock
    mockVaultContract.computeForwarderAddress.mockResolvedValue(
      testVaultAddress
    );
    mockVaultContract.sweep.mockResolvedValue({ wait: jest.fn() });
    mockVaultContract.batchSweep.mockResolvedValue({ wait: jest.fn() });

    // Setup Token contract mock
    mockTokenContract.balanceOf.mockResolvedValue(100n);

    // Mock config
    (getChainConfigOrThrow as jest.Mock).mockReturnValue({
      chainId: testChainId,
      contract: '0xContractAddress',
    });

    // Mock constructContract to return different contracts based on address
    (constructContract as jest.Mock).mockImplementation(
      (chainId: number, address: string) => {
        if (address === '0xContractAddress') {
          return mockVaultContract;
        }
        return mockTokenContract; // Any other address is a token contract
      }
    );

    (getProvider as jest.Mock).mockReturnValue(mockProvider);
  });

  describe('computeAddress', () => {
    beforeEach(() => {
      (decode as jest.Mock).mockReturnValue({
        chainId: testChainId,
        target: testTarget,
        salt: testSalt,
      });
    });

    it('computes vault address correctly', async () => {
      const vault = new Vault();
      const address = await vault.computeAddress(testId);

      expect(decode).toHaveBeenCalledWith(testId);
      expect(getChainConfigOrThrow).toHaveBeenCalledWith(testChainId);
      expect(constructContract).toHaveBeenCalledWith(
        testChainId,
        '0xContractAddress',
        expect.any(Array)
      );
      expect(mockVaultContract.computeForwarderAddress).toHaveBeenCalledWith(
        testTarget,
        testSalt
      );
      expect(address).toBe(testVaultAddress);
    });
  });

  describe('sweep', () => {
    let testRequest: { id: string; tokens: string[] };

    beforeEach(() => {
      testRequest = { id: testId, tokens: [testToken] };
      (decode as jest.Mock).mockReturnValue({
        chainId: testChainId,
        target: testTarget,
        salt: testSalt,
      });
    });

    it('throws if no signer provided', async () => {
      const vault = new Vault();
      await expect(vault.sweep(testRequest)).rejects.toThrow('Signer required');
    });

    describe('vault has no funds', () => {
      describe('token request', () => {
        beforeEach(() => {
          mockTokenContract.balanceOf.mockResolvedValue(0n);
        });

        it('throws error', async () => {
          const vault = new Vault(mockSigner);
          await expect(vault.sweep(testRequest)).rejects.toThrow(
            `Vault ${testVaultAddress} does not have any funds!`
          );
        });
      });

      describe('native token request', () => {
        beforeEach(() => {
          testRequest.tokens = [];
          mockProvider.getBalance.mockResolvedValue(0n);
        });

        it('throws error', async () => {
          const vault = new Vault(mockSigner);
          await expect(vault.sweep(testRequest)).rejects.toThrow(
            `Vault ${testVaultAddress} does not have any funds!`
          );
        });
      });
    });

    describe('valid request', () => {
      it('executes sweep transaction', async () => {
        const vault = new Vault(mockSigner);
        const tx = await vault.sweep(testRequest);

        expect(mockVaultContract.sweep).toHaveBeenCalledWith(
          testTarget,
          testSalt,
          [testToken]
        );
        expect(tx).toEqual({ wait: expect.any(Function) });
      });

      it('waits for transaction when requested', async () => {
        const mockWait = jest.fn();
        mockVaultContract.sweep.mockResolvedValue({ wait: mockWait });

        const vault = new Vault(mockSigner);
        await vault.sweep(testRequest, true);

        expect(mockWait).toHaveBeenCalled();
      });
    });
  });

  describe('batchSweep', () => {
    let testRequests: { id: string; tokens: string[] }[];

    beforeEach(() => {
      testRequests = [
        { id: testId, tokens: [testToken] },
        { id: 'encodedId456', tokens: [testToken] },
      ];

      (decode as jest.Mock).mockImplementation((id: string) => {
        if (id === testId) {
          return {
            chainId: testChainId,
            target: testTarget,
            salt: testSalt,
          };
        }
        return {
          chainId: testChainId,
          target: '0xTargetAddress2',
          salt: '0xSalt2',
        };
      });
    });

    it('throws if no signer provided', async () => {
      const vault = new Vault();
      await expect(vault.batchSweep(testRequests)).rejects.toThrow(
        'Signer required'
      );
    });

    describe('requests are on different chains', () => {
      beforeEach(() => {
        (decode as jest.Mock)
          .mockImplementationOnce(() => ({
            chainId: 1,
            target: testTarget,
            salt: testSalt,
          }))
          .mockImplementationOnce(() => ({
            chainId: 2,
            target: '0xTargetAddress2',
            salt: '0xSalt2',
          }));
      });

      it('throws error', async () => {
        const vault = new Vault(mockSigner);
        await expect(vault.batchSweep(testRequests)).rejects.toThrow(
          'BatchSweep can only perform on same chainId!'
        );
        expect(mockVaultContract.batchSweep).not.toHaveBeenCalled();
      });
    });

    describe('all requests have no balance', () => {
      beforeEach(() => {
        mockTokenContract.balanceOf.mockResolvedValue(0n);
      });

      it('throws error', async () => {
        const vault = new Vault(mockSigner as Signer);

        await expect(vault.batchSweep(testRequests)).rejects.toThrow(
          'No valid request to process!'
        );
        expect(mockVaultContract.batchSweep).not.toHaveBeenCalled();
      });
    });

    describe('valid requests', () => {
      describe('some requests have no balance', () => {
        beforeEach(() => {
          mockTokenContract.balanceOf
            .mockResolvedValueOnce(100n) // First token has balance
            .mockResolvedValueOnce(0n); // Second token has no balance
        });

        it('processes only valid requests', async () => {
          const vault = new Vault(mockSigner);
          await vault.batchSweep(testRequests);

          expect(mockVaultContract.batchSweep).toHaveBeenCalledWith([
            {
              destination: testTarget,
              salt: testSalt,
              tokens: [testToken],
            },
          ]);
        });
      });

      it('processes requests', async () => {
        const vault = new Vault(mockSigner);
        await vault.batchSweep(testRequests);

        expect(mockVaultContract.batchSweep).toHaveBeenCalledWith([
          {
            destination: testTarget,
            salt: testSalt,
            tokens: [testToken],
          },
          {
            destination: '0xTargetAddress2',
            salt: '0xSalt2',
            tokens: [testToken],
          },
        ]);
      });

      it('waits for transaction when requested', async () => {
        const mockWait = jest.fn();
        mockVaultContract.batchSweep.mockResolvedValue({ wait: mockWait });

        const vault = new Vault(mockSigner);
        await vault.batchSweep(testRequests, true);

        expect(mockWait).toHaveBeenCalled();
      });
    });
  });
});
