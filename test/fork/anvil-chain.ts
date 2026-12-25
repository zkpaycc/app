import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
import { findFreePort } from '../free-port.js';
import { FORK_TEST_ACCOUNTS, type ForkChain, type ForkProfile } from './config.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';
import { RpcFaultProxy } from './rpc-fault-proxy.js';
import { TEST_CONTRACTS_ABI } from './test-contracts.js';

const { payerAddress } = FORK_TEST_ACCOUNTS;
const ENOUGH_GAS = numberToHex(10_000_000);
const PAYER_USDC = 10_000_000_000n;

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
  readonly proxy = new RpcFaultProxy();
  readonly network: string;
  readonly usdc: Address;
  private readonly chainId: number;
  private url = '';
  private node: ChildProcess | undefined;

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
    this.node = spawn(findAnvil(), this.listArguments(port), { stdio: 'ignore' });
    await vi.waitFor(() => this.rpc('eth_chainId'), { timeout: 15_000 });
    await this.proxy.start(this.url);
    await this.deployZkpay();
  }

  stop(): void {
    this.proxy.stop();
    this.node?.kill();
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

  private listArguments(port: string): string[] {
    const chainId = String(this.chainId);
    const hardfork = this.hardfork === undefined ? [] : ['--hardfork', this.hardfork];
    return ['--host', '127.0.0.1', '--port', port, '--chain-id', chainId, '--silent', ...hardfork];
  }

  private async deployZkpay(): Promise<void> {
    await this.send(buildDeployFactoryTx(payerAddress));
    await this.rpc('anvil_setCode', [this.usdc, TEST_CONTRACTS.TestERC20.deployedBytecode]);
    await this.mint(this.usdc, payerAddress, PAYER_USDC);
  }
}

function findAnvil(): string {
  const installed = join(homedir(), '.foundry', 'bin', 'anvil');
  const found = [process.env['ANVIL_BIN'], installed, 'anvil']
    .filter((path) => path !== undefined)
    .find((path) => spawnSync(path, ['--version']).status === 0);
  if (found === undefined) {
    throw new Error('Anvil was not found. Install Foundry v1.11.0 or set ANVIL_BIN.');
  }
  return found;
}
