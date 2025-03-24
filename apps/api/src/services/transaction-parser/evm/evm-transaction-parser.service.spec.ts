import { faker } from '@faker-js/faker';
import { Test, TestingModule } from '@nestjs/testing';
import { MockProxy, anyArray, mock } from 'jest-mock-extended';

import { ethers } from 'ethers';

import { TransactionParserModule } from '../transaction-parser.module';

import { EVMProviderFactory, TransactionParserFactory } from '../factory';
import { TransactionParser } from '../type';

describe('EVMTransactionParser', () => {
  let providerFactory: MockProxy<EVMProviderFactory>;
  let provider: MockProxy<ethers.JsonRpcProvider>;
  let parser: TransactionParser;

  beforeEach(async () => {
    provider = mock<ethers.JsonRpcProvider>();
    providerFactory = mock<EVMProviderFactory>();
    providerFactory.issue.mockReturnValue(provider);

    const module: TestingModule = await Test.createTestingModule({
      imports: [TransactionParserModule],
    })
      .overrideProvider(EVMProviderFactory)
      .useValue(providerFactory)
      .compile();

    const factory = module.get(TransactionParserFactory);
    parser = factory.issue(11155111);
  });

  describe('parse', () => {
    const blockNumber = faker.number.int();
    const timestamp = faker.date.recent().getTime();

    beforeEach(() => {
      provider.getBlock.calledWith(blockNumber).mockResolvedValue({
        number: blockNumber,
        timestamp,
        prefetchedTransactions: [
          {
            from: '0x7dC3551854871305AA68C0686f99333a1FddC4C5',
            to: '0x830C19031d2E2AA6a87F45194f0647144c2455C3',
            value: '80000000000000000',
            hash: '0xe0f545f72611a2dd5e5329858a66b0ca244f700dd665d2201a47ae11d64c0de1',
            data: '',
          },
          {
            from: '0x2Fc617E933a52713247CE25730f6695920B3befe',
            to: null, // expected not to have token transfer for empty `to` transaction
            value: '10000000000000000',
            hash: '0xee0bb7b26c95b93fc844c41cfb5521a25b2ce384bc785b88615143fe00be4f5f',
            data: '',
          },
          {
            from: '0x1fc35B79FB11Ea7D4532dA128DfA9Db573C51b09',
            to: '0xb911D56622ce47C1f1E4bcA40B23d5C7d1B93cc7',
            value: '500000000000000000',
            hash: '0x54e5d40374f2086d133c6ebeeeb8fcb22bf08ddc3fa6bd751dffcc5d4f65ec10',
            data: '0x',
          },
          {
            // native token transfer with data (contract integration)
            from: '0x1fc35B79FB11Ea7D4532dA128DfA9Db573C51b09',
            to: '0xD787B8c874BbC536d3Fcc10882352f635D29C27A',
            value: '1000000000000000',
            hash: '0xdc7741acda141343267b09dc34983909db17eb704f0b175ff5976499fc485ba3',
            data: '0x40c10f190000000000000000000000003f4b6664338f23d2397c953f2ab4ce8031663f800000000000000000000000000000000000000000000000008ac7230489e80000',
          },
          {
            // erc20 mint
            from: '0x602f1c5A7001Ff6ee6B64dF1d8355905b24cAAB2',
            to: '0xf875fEcfF122927E53C3b07F4258C690b026004b',
            value: '0',
            hash: '0x1edc400c1bc39742dcd05cc4cbee46b4efacb8eaa041e07f2a954abf3062f109',
            data: '0x40c10f190000000000000000000000003f4b6664338f23d2397c953f2ab4ce8031663f800000000000000000000000000000000000000000000000008ac7230489e80000',
          },
          {
            // erc20 transfer
            from: '0x9BAE3A9cBac6E769D980f6ce0fd52397dD45d361',
            to: '0xB84E5D9DD454d8894A455C6d1A8ede9d29321D2e',
            value: '0',
            hash: '0x2a28b73f93df1600ac68105527af56fdd8cbda4d4023ed4c91bb257d3f444402',
            data: '0xa9059cbb00000000000000000000000031d1c7751eaa6374d4138597e8c7b5a1605cc43c0000000000000000000000000000000000000000000000000000000000000064',
          },
          {
            // erc721 mint
            from: '0xB260A2a2F8BEaFeCe9c9E4068b9704553cD87b01',
            to: '0x04F6A7f9511C11dbBB2d5f590Fcdb578a52B6Faf',
            value: '0',
            hash: '0x8f875b9b7e5fcd5cbc374f36eb7b4cffb72ec3fafd43b2f47c321dca420a4362',
            data: '0xda35741f0000000000000000000000001766f77e39b6752dbb3a9855fccc5496a6010a8a0000000000000000000000000000000000000000000000000000000000000001',
          },
          {
            // erc721 transfer
            from: '0x45859319D9A362f2146d0431DC30aB8f0ef1Be73',
            to: '0x6Fb2c2483e61e38A570C1e2B87435d393A7c7C64',
            value: '0',
            hash: '0xba897e00ef532f4891881d5acc1e3ae2259f83e5deea4cf34b9eb4efcbc5e9d0',
            data: '0x23b872dd00000000000000000000000045859319d9a362f2146d0431dc30ab8f0ef1be7300000000000000000000000066d56d1bedb6ffbe38c15d6aa986eff80c801ba3000000000000000000000000000000000000000000000000000000000000013a',
          },
        ],
      } as any);

      provider.getLogs.mockResolvedValue([
        {
          address: '0x3F4B6664338F23d2397c953f2AB4Ce8031663f80',
          blockHash:
            '0xb71bb053ef77ee29eee513cfef6ff7c8e952581d24bd2bb628a3e68f74d0e738',
          blockNumber,
          data: '0x0000000000000000000000000000000000000000000000008ac7230489e80000',
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            '0x0000000000000000000000000000000000000000000000000000000000000000',
            '0x000000000000000000000000602f1c5a7001ff6ee6b64df1d8355905b24caab2',
          ],
          transactionHash:
            '0x1edc400c1bc39742dcd05cc4cbee46b4efacb8eaa041e07f2a954abf3062f109',
        },
        {
          address: '0xB84E5D9DD454d8894A455C6d1A8ede9d29321D2e',
          blockHash:
            '0xc1d2685e00c157830a93ef48a3dbd0732f2aa1d35af669443db0bd0310476ccd',
          blockNumber,
          data: '0x0000000000000000000000000000000000000000000000000000000000000064',
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            '0x0000000000000000000000009bae3a9cbac6e769d980f6ce0fd52397dd45d361',
            '0x00000000000000000000000031d1c7751eaa6374d4138597e8c7b5a1605cc43c',
          ],
          transactionHash:
            '0x2a28b73f93df1600ac68105527af56fdd8cbda4d4023ed4c91bb257d3f444402',
        },
        {
          address: '0x04F6A7f9511C11dbBB2d5f590Fcdb578a52B6Faf',
          blockHash:
            '0xbfa9b739b0440a0c434ffcf793416e851bf491d905c917df72c5e0693ab93430',
          blockNumber,
          data: '0x',
          removed: false,
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            '0x0000000000000000000000000000000000000000000000000000000000000000',
            '0x0000000000000000000000001766f77e39b6752dbb3a9855fccc5496a6010a8a',
            '0x0000000000000000000000000000000000000000000000000000000000000001',
          ],
          transactionHash:
            '0x8f875b9b7e5fcd5cbc374f36eb7b4cffb72ec3fafd43b2f47c321dca420a4362',
        },
        {
          address: '0x6Fb2c2483e61e38A570C1e2B87435d393A7c7C64',
          blockHash:
            '0x98459300c1e51e21d7900a5285f878b891de2b734fbf1620bb5463630d55b045',
          blockNumber,
          data: '0x',
          topics: [
            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
            '0x00000000000000000000000045859319d9a362f2146d0431dc30ab8f0ef1be73',
            '0x00000000000000000000000066d56d1bedb6ffbe38c15d6aa986eff80c801ba3',
            '0x000000000000000000000000000000000000000000000000000000000000013a',
          ],
          transactionHash:
            '0xba897e00ef532f4891881d5acc1e3ae2259f83e5deea4cf34b9eb4efcbc5e9d0',
        },
      ] as any);

      provider.send.calledWith('trace_block', anyArray()).mockResolvedValue([
        {
          action: {
            callType: 'call',
            from: '0x1fc35B79FB11Ea7D4532dA128DfA9Db573C51b09',
            gas: '0x2ab11',
            input:
              '0xe11013dd0000000000000000000000001fc35B79FB11Ea7D4532dA128DfA9Db573C51b090000000000000000000000000000000000000000000000000000000000030d400000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000b7375706572627269646765000000000000000000000000000000000000000000',
            to: '0xb911D56622ce47C1f1E4bcA40B23d5C7d1B93cc7',
            value: '0x6f05b59d3b20000',
          },
          blockHash:
            '0x98459300c1e51e21d7900a5285f878b891de2b734fbf1620bb5463630d55b045',
          blockNumber,
          result: { gasUsed: '0x28781', output: '0x' },
          subtraces: 2,
          traceAddress: [],
          transactionHash:
            '0x54e5d40374f2086d133c6ebeeeb8fcb22bf08ddc3fa6bd751dffcc5d4f65ec10',
          transactionPosition: 91,
          type: 'call',
        },
        {
          action: {
            callType: 'call',
            from: '0x63b0c00d5ceef6eb534c7e0219ec9abc8981ad33',
            gas: '0x2ab11',
            input:
              '0xe11013dd00000000000000000000000063b0c00d5ceef6eb534c7e0219ec9abc8981ad330000000000000000000000000000000000000000000000000000000000030d400000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000b7375706572627269646765000000000000000000000000000000000000000000',
            to: '0xfd0bf71f60660e2f608ed56e1659c450eb113120',
            value: '0x38d7ea4c68000',
          },
          blockHash:
            '0x98459300c1e51e21d7900a5285f878b891de2b734fbf1620bb5463630d55b045',
          blockNumber,
          result: { gasUsed: '0x28781', output: '0x' },
          subtraces: 2,
          traceAddress: [],
          transactionHash:
            '0xdc7741acda141343267b09dc34983909db17eb704f0b175ff5976499fc485ba3',
          transactionPosition: 94,
          type: 'call',
        },
      ]);
    });

    it('returns all native & erc20 transactions', async () => {
      await expect(parser.parse(blockNumber)).resolves.toEqual([
        {
          block: blockNumber,
          from: '0x7dC3551854871305AA68C0686f99333a1FddC4C5',
          to: '0x830C19031d2E2AA6a87F45194f0647144c2455C3',
          amount: '80000000000000000',
          token: { category: 'Native' },
          hash: '0xe0f545f72611a2dd5e5329858a66b0ca244f700dd665d2201a47ae11d64c0de1',
          timestamp,
        },
        {
          block: blockNumber,
          from: '0x1fc35B79FB11Ea7D4532dA128DfA9Db573C51b09',
          to: '0xb911D56622ce47C1f1E4bcA40B23d5C7d1B93cc7',
          amount: '500000000000000000',
          token: { category: 'Native' },
          hash: '0x54e5d40374f2086d133c6ebeeeb8fcb22bf08ddc3fa6bd751dffcc5d4f65ec10',
          timestamp,
        },
        {
          block: blockNumber,
          from: '0x0000000000000000000000000000000000000000',
          to: '0x602f1c5A7001Ff6ee6B64dF1d8355905b24cAAB2',
          amount: '10000000000000000000',
          token: {
            category: 'ERC20',
            address: '0x3F4B6664338F23d2397c953f2AB4Ce8031663f80',
          },
          hash: '0x1edc400c1bc39742dcd05cc4cbee46b4efacb8eaa041e07f2a954abf3062f109',
          timestamp,
        },
        {
          block: blockNumber,
          from: '0x9BAE3A9cBac6E769D980f6ce0fd52397dD45d361',
          to: '0x31d1C7751EAA6374D4138597e8c7b5a1605cC43c',
          amount: '100',
          token: {
            category: 'ERC20',
            address: '0xB84E5D9DD454d8894A455C6d1A8ede9d29321D2e',
          },
          hash: '0x2a28b73f93df1600ac68105527af56fdd8cbda4d4023ed4c91bb257d3f444402',
          timestamp,
        },
      ]);
    });
  });
});
