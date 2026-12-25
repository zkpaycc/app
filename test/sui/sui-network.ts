import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import {
  getSnapshot,
  type Asset,
  type SchemeDeployment,
  type Snapshot,
} from '@zkpay/registry';
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/sdk/sui';
import { buildCreateRegistryTx, buildImmutablePublishTx } from '@zkpay/sdk/sui/sweep';
import { findFreePort } from '../free-port.js';
import type { TestCoin } from './test-coin.js';

export const NETWORK = 'sui:testnet';

const DAY_MS = 24 * 60 * 60 * 1000;
const READY_WITHIN_MS = 30_000;
const MOST_ARGUMENTS = 500;

export interface Money {
  readonly to: string;
  readonly coins?: readonly bigint[];
  readonly balance?: bigint;
  /** SUI when it is left out. */
  readonly coin?: Pick<TestCoin, 'type' | 'supply'> | undefined;
}

export class SuiNetwork {
  readonly client: SuiGrpcClient;
  /** The registry data in which `sui:testnet` is this network. */
  snapshot: Snapshot = getSnapshot();

  private constructor(
    readonly url: string,
    private readonly directory: string,
    private readonly node: ChildProcess,
    readonly bank: Ed25519Keypair,
  ) {
    this.client = new SuiGrpcClient({ baseUrl: url, network: 'localnet' });
  }

  static async start({ epochMs = DAY_MS } = {}): Promise<SuiNetwork> {
    const sui = findSui();
    const directory = await mkdtemp(join(tmpdir(), 'zkpay-sui-'));
    await promisify(execFile)(sui, [
      ...['genesis', '--force', '--working-dir', directory],
      ...['--committee-size', '1', '--epoch-duration-ms', String(epochMs)],
    ]);
    const port = String(await findFreePort());
    const node = spawn(
      sui,
      ['start', '--network.config', directory, '--fullnode-rpc-port', port],
      { stdio: 'ignore' },
    );
    const bank = await readFirstKey(join(directory, 'sui.keystore'));
    const network = new SuiNetwork(`http://127.0.0.1:${port}`, directory, node, bank);
    try {
      await network.waitUntilReady();
      await network.deployContract();
      return network;
    } catch (error) {
      await network.stop();
      throw error;
    }
  }

  get deployment(): SchemeDeployment {
    const found = this.snapshot.schemeDeployments.find(({ caip2 }) => caip2 === NETWORK);
    if (found === undefined) throw new Error(`No package is deployed on ${NETWORK}`);
    return found;
  }

  get nativeCoin(): Asset {
    const found = this.snapshot.assets.find(
      ({ network, contract }) => network === NETWORK && contract === null,
    );
    if (found === undefined) throw new Error(`${NETWORK} has no coin of its own`);
    return found;
  }

  listAsset(asset: Asset): void {
    this.snapshot = { ...this.snapshot, assets: [...this.snapshot.assets, asset] };
  }

  async stop(): Promise<void> {
    const exited = once(this.node, 'exit');
    this.node.kill();
    await exited;
    await rm(this.directory, { recursive: true, force: true });
  }

  async run(transaction: Transaction) {
    const result = await this.client.core.signAndExecuteTransaction({
      signer: this.bank,
      transaction,
      include: { effects: true, objectTypes: true },
    });
    const { digest, status, effects, objectTypes } = result.Transaction ?? result.FailedTransaction;
    if (!status.success) throw new Error(`The transaction failed: ${status.error.message}`);
    await this.waitFor(digest);
    const listChanged = (type: RegExp): string[] =>
      Object.keys(objectTypes).filter((id) => type.test(objectTypes[id] ?? ''));
    const published = effects.changedObjects.find(({ outputState }) => outputState === 'PackageWrite');
    return { listChanged, packageId: published?.objectId ?? '' };
  }

  async waitFor(digest: string): Promise<void> {
    await this.client.core.waitForTransaction({ digest, pollSchedule: [0, 50] });
  }

  async pay(...payments: readonly Money[]): Promise<void> {
    const transaction = new Transaction();
    for (const { to, coins = [], balance = 0n, coin } of payments) {
      const source = coin === undefined ? transaction.gas : transaction.object(coin.supply);
      for (let start = 0; start < coins.length; start += MOST_ARGUMENTS) {
        const amounts = coins.slice(start, start + MOST_ARGUMENTS);
        const made = transaction.splitCoins(source, amounts);
        transaction.transferObjects(
          amounts.map((_, index) => made[index] ?? made),
          to,
        );
      }
      if (balance > 0n) {
        transaction.moveCall({
          target: '0x2::coin::send_funds',
          typeArguments: [coin?.type ?? SUI_NATIVE_COIN_TYPE],
          arguments: [transaction.splitCoins(source, [balance]), transaction.pure.address(to)],
        });
      }
    }
    await this.run(transaction);
  }

  async readBalance(owner: string, coinType: string = SUI_NATIVE_COIN_TYPE) {
    const { balance } = await this.client.core.getBalance({ owner, coinType });
    return { inCoins: BigInt(balance.coinBalance), inBalance: BigInt(balance.addressBalance) };
  }

  async countCoins(owner: string, coinType: string = SUI_NATIVE_COIN_TYPE): Promise<number> {
    return (await this.client.core.listCoins({ owner, coinType, limit: 1_000 })).objects.length;
  }

  async readEpoch(): Promise<bigint> {
    const { response } = await this.client.ledgerService.getEpoch({
      readMask: { paths: ['epoch'] },
    });
    return response.epoch?.epoch ?? 0n;
  }

  async waitForEpoch(epoch: bigint): Promise<void> {
    while ((await this.readEpoch()) < epoch) await wait(200);
  }

  /** The node answers a little earlier than it knows who owns what. */
  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + READY_WITHIN_MS;
    while (!(await this.canPay())) {
      if (Date.now() > deadline) throw new Error('The Sui node did not start in time');
      await wait(50);
    }
  }

  private async canPay(): Promise<boolean> {
    try {
      return (await this.readBalance(this.bank.toSuiAddress())).inCoins > 0n;
    } catch {
      return false;
    }
  }

  private async deployContract(): Promise<void> {
    const deployer = this.bank.toSuiAddress();
    const { packageId } = await this.run(buildImmutablePublishTx(deployer));
    const created = await this.run(buildCreateRegistryTx(deployer, packageId));
    const [anchor = ''] = created.listChanged(/::deposit::Registry$/);
    const { schemeDeployments } = this.snapshot;
    this.snapshot = {
      ...this.snapshot,
      schemeDeployments: schemeDeployments.map((deployment) =>
        deployment.caip2 === NETWORK ? { ...deployment, anchor, packageId } : deployment,
      ),
    };
  }
}

function findSui(): string {
  const candidates = [process.env['SUI_BIN'], 'sui', join(homedir(), '.local', 'bin', 'sui')];
  const found = candidates
    .filter((path) => path !== undefined)
    .find((path) => spawnSync(path, ['--version']).status === 0);
  if (found === undefined) {
    throw new Error('The Sui CLI was not found. Install mainnet-v1.86.1 or set SUI_BIN.');
  }
  return found;
}

/** Every account that genesis makes holds plenty of SUI. */
async function readFirstKey(keystore: string): Promise<Ed25519Keypair> {
  const [first = ''] = JSON.parse(await readFile(keystore, 'utf8')) as string[];
  return Ed25519Keypair.fromSecretKey(Buffer.from(first, 'base64').subarray(1));
}
