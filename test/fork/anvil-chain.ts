import { buildDeployFactoryTx } from '@zkpay/sdk/evm/sweep';
import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  numberToHex,
  type Address,
  type Hex,
} from 'viem';
import { vi } from 'vitest';
import { findAnvil } from '../anvil.js';
import { runInBackground } from '../child-process.js';
import { eventually } from '../eventually.js';
import { findFreePort } from '../free-port.js';
import { FORK_TEST_ACCOUNTS, type ForkChain, type ForkProfile } from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { RpcFaultProxy } from './rpc-fault-proxy.js';
import { TEST_CONTRACTS_ABI } from './test-contracts.js';

const { payerAddress } = FORK_TEST_ACCOUNTS;
const ENOUGH_GAS = numberToHex(10_000_000);
const PAYER_USDC = 10_000_000_000n;
/** Anvil calls a block safe once one more epoch follows it. */
const ONE_BLOCK_PER_EPOCH = ['--slots-in-an-epoch', '1'];

interface Transaction {
  readonly to?: Address;
  readonly value?: bigint;
  readonly data?: Hex;
}

export interface Receipt {
  readonly transactionHash: Hex;
  readonly blockNumber: Hex;
  readonly status: '0x1' | '0x0';
  readonly contractAddress: Address | null;
}

export class AnvilChain {
  readonly proxy = new RpcFaultProxy(() => this.untilMined());
  readonly network: string;
  readonly usdc: Address;
  private readonly chainId: number;
  private readonly resources = new AsyncDisposableStack();
  private url = '';

  constructor(
    { caip2, chainId, usdcAddress }: ForkChain,
    readonly hardfork?: ForkProfile,
  ) {
    this.network = caip2;
    this.usdc = usdcAddress;
    this.chainId = chainId;
  }

  async start(): Promise<void> {
    const port = String(await findFreePort());
    this.url = `http://127.0.0.1:${port}`;
    await runInBackground(this.resources, findAnvil(), this.listArguments(port));
    await eventually(() => this.rpc('eth_chainId'), { timeout: 15_000 });
    await this.proxy.start(this.url);
    await this.deployZkpay();
  }

  async stop(): Promise<void> {
    this.proxy.stop();
    await this.resources.disposeAsync();
  }

  async rpc<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const { result, error } = (await response.json()) as {
      result: T;
      error?: { readonly message: string };
    };
    if (error !== undefined) throw new Error(`${method} failed: ${error.message}`);
    return result;
  }

  async send(
    { value = 0n, ...call }: Transaction,
    expected: 'success' | 'revert' = 'success',
  ): Promise<Receipt> {
    const hash = await this.rpc<Hex>('eth_sendTransaction', [
      { ...call, from: payerAddress, value: numberToHex(value), gas: ENOUGH_GAS },
    ]);
    const receipt = await vi.waitUntil(
      () => this.rpc<Receipt | null>('eth_getTransactionReceipt', [hash]),
      { timeout: 10_000, interval: 20 },
    );
    if ((receipt.status === '0x1') !== (expected === 'success')) {
      throw new Error(`Transaction ${hash} did not end in a ${expected}`);
    }
    return receipt;
  }

  pay(to: Address, amount: bigint, token?: Address): Promise<Receipt> {
    if (token === undefined) return this.send({ to, value: amount });
    const args = [to, amount] as const;
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args });
    return this.send({ to: token, data });
  }

  mint(token: Address, to: Address, amount: bigint): Promise<Receipt> {
    const args = [to, amount] as const;
    const data = encodeFunctionData({ abi: TEST_CONTRACTS_ABI, functionName: 'mint', args });
    return this.send({ to: token, data });
  }

  async deploy(creationCode: Hex): Promise<Address> {
    const { contractAddress } = await this.send({ data: creationCode });
    if (contractAddress === null) throw new Error('No contract was created');
    return getAddress(contractAddress);
  }

  async readBalance(holder: Address, token?: Address): Promise<bigint> {
    if (token === undefined) {
      return BigInt(await this.rpc<Hex>('eth_getBalance', [holder, 'latest']));
    }
    const args = [holder] as const;
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args });
    return BigInt(await this.rpc<Hex>('eth_call', [{ to: token, data }, 'latest']));
  }

  async mineBlock(): Promise<void> {
    await this.rpc('evm_mine');
  }

  async nextBlockNumber(): Promise<bigint> {
    return BigInt(await this.rpc<Hex>('eth_blockNumber')) + 1n;
  }

  /** Anvil answers before it has mined, and a test would sometimes read the state from before. */
  private async untilMined(): Promise<void> {
    if (!(await this.rpc<boolean>('anvil_getAutomine'))) return;
    await vi.waitUntil(async () => {
      const { pending } = await this.rpc<{ pending: Hex }>('txpool_status');
      return Number(pending) === 0;
    }, { timeout: 10_000, interval: 5 });
  }

  private listArguments(port: string): string[] {
    return [
      ...['--host', '127.0.0.1', '--port', port, '--silent'],
      ...['--chain-id', String(this.chainId)],
      ...(this.hardfork === undefined ? [] : ['--hardfork', this.hardfork]),
      ...ONE_BLOCK_PER_EPOCH,
    ];
  }

  private async deployZkpay(): Promise<void> {
    await this.send(buildDeployFactoryTx(payerAddress));
    await this.rpc('anvil_setCode', [this.usdc, TEST_CONTRACTS.TestERC20.deployedBytecode]);
    await this.mint(this.usdc, payerAddress, PAYER_USDC);
  }
}
