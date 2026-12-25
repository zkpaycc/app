import type { Snapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/evm';
import { buildDeployFactoryTx } from '@zkpay/sdk/evm/sweep';
import {
  concatHex,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  pad,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { startAnvil, type Anvil } from '../anvil.js';
import { TEST_CONTRACTS } from '../fork/fixtures/bytecodes.js';
import { NETWORK } from '../payments.js';
import { inBatches } from './in-batches.js';
import type { Coin, LocalChain, Transfer } from './local-chain.js';

const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TREASURY = getAddress(schemeConstants().treasury);
/** Has coin on every real chain, so the monitor asks what a payment from it would cost. */
const FUNDED_EVERYWHERE = '0x000000000000000000000000000000000000dEaD';
const ETHER = 10n ** 18n;
const TEST_TOKEN_ABI = parseAbi(['function mint(address to, uint256 amount)']);
const MULTI_SEND_ABI = parseAbi(['function multiSend(bytes transactions) payable']);

export class BaseChain implements LocalChain {
  readonly network = NETWORK;
  readonly family = 'eip155';
  readonly nativeSymbol = 'ETH';
  readonly nativePrice = ETHER / 100n;
  readonly node: { readonly url: string; readonly transport: 'json-rpc' };
  private readonly payUsdc = inBatches<Transfer>((transfers) =>
    this.mine({
      to: this.batchPayer,
      data: encodeFunctionData({
        abi: MULTI_SEND_ABI,
        functionName: 'multiSend',
        args: [concatHex(transfers.map(packTransfer))],
      }),
      gas: 15_000_000n,
    }),
  );
  private turn = 0;

  private constructor(
    private readonly anvil: Anvil,
    private readonly payers: readonly Address[],
    private readonly batchPayer: Address,
    readonly operatorKey: { readonly LOCAL_EVM_PRIVATE_KEY: Hex },
  ) {
    this.node = { url: anvil.url, transport: 'json-rpc' };
  }

  static async start(resources: AsyncDisposableStack): Promise<BaseChain> {
    const anvil = await startAnvil(
      resources,
      ...['--chain-id', '8453'],
      ...['--block-time', '1'],
      ...['--slots-in-an-epoch', '1'],
      ...['--gas-limit', '200000000'],
      ...['--accounts', '20'],
    );
    const { client } = anvil;
    const [deployer, , ...payers] = await client.getAddresses();
    if (deployer === undefined) throw new Error('Anvil has no accounts');
    const send = async (transaction: { to?: Address; data: Hex }) => {
      const hash = await client.sendTransaction({ ...transaction, account: deployer, chain: null });
      return client.waitForTransactionReceipt({ hash });
    };
    await client.setCode({ address: USDC, bytecode: TEST_CONTRACTS['TestERC20'].deployedBytecode });
    await send(buildDeployFactoryTx(deployer));
    const { contractAddress } = await send({ data: TEST_CONTRACTS['MiniMultiSend'].creationCode });
    if (!contractAddress) throw new Error('The batch contract was not deployed');
    await send({
      to: USDC,
      data: encodeFunctionData({
        abi: TEST_TOKEN_ABI,
        functionName: 'mint',
        args: [contractAddress, ETHER],
      }),
    });
    const operator = generatePrivateKey();
    for (const address of [privateKeyToAddress(operator), FUNDED_EVERYWHERE] as const) {
      await client.setBalance({ address, value: 100n * ETHER });
    }
    return new BaseChain(anvil, payers, contractAddress, { LOCAL_EVM_PRIVATE_KEY: operator });
  }

  describeIn(registry: Snapshot): Snapshot {
    return {
      ...registry,
      // For a mainnet, the worker would need prices and a daily limit.
      networks: registry.networks.map((network) =>
        network.caip2 === NETWORK ? { ...network, testnet: true } : network,
      ),
      schemeDeployments: registry.schemeDeployments.map((deployment) =>
        deployment.caip2 === NETWORK
          ? {
              ...deployment,
              status: 'active',
              anchor: schemeConstants().factory,
              treasury: TREASURY,
              deployBlock: 1,
              deployTx: `0x${'11'.repeat(32)}`,
            }
          : deployment,
      ),
    };
  }

  createWallet(): Promise<string> {
    return Promise.resolve(privateKeyToAddress(generatePrivateKey()));
  }

  async pay(transfer: Transfer): Promise<void> {
    await (transfer.coin === 'USDC'
      ? this.payUsdc(transfer)
      : this.mine({ to: getAddress(transfer.to), value: transfer.amount }));
  }

  balanceOf(holder: string, coin: Coin): Promise<bigint> {
    const address = getAddress(holder);
    return coin === 'native'
      ? this.anvil.client.getBalance({ address })
      : this.anvil.client.readContract({
          address: USDC,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [address],
        });
  }

  readFeesSinceStart(coin: Coin): Promise<bigint> {
    return this.balanceOf(TREASURY, coin);
  }

  private async mine(transaction: {
    to: Address;
    value?: bigint;
    data?: Hex;
    gas?: bigint;
  }): Promise<void> {
    const { client } = this.anvil;
    this.turn += 1;
    const account = this.payers[this.turn % this.payers.length] ?? null;
    const hash = await client.sendTransaction({ ...transaction, account, chain: null });
    const { status } = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (status !== 'success') throw new Error(`Transaction ${hash} failed`);
  }
}

function packTransfer({ to, amount }: Transfer): Hex {
  const call = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [getAddress(to), amount],
  });
  const length = (call.length - 2) / 2;
  return concatHex(['0x00', USDC, pad('0x00', { size: 32 }), toHex(length, { size: 32 }), call]);
}
