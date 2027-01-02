import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/chains/sui';
import { buildCreateRegistryTx, buildImmutablePublishTx } from '@zkpay/chains/sui/sweep';
import { findProgram, runInBackground } from '../child-process.js';
import { findFreePort } from '../free-port.js';
import { openTemporaryFolder } from '../temporary-folder.js';
import type { TestCoin } from './test-coin.js';

export const NETWORK = 'sui:testnet';

const DAY_MS = 24 * 60 * 60 * 1000;
const READY_WITHIN_MS = 30_000;
const MOST_ARGUMENTS = 500;

export interface Money {
  readonly to: string;
  readonly coins?: readonly bigint[];
  readonly partyCoins?: readonly bigint[];
  readonly balance?: bigint;
  readonly coin?: TestCoin | undefined;
}

export interface SuiConnectionInfo {
  readonly url: string;
  readonly bankSecretKey: string;
  readonly packageId: string;
  readonly rootId: string;
  readonly registryId: string;
}

export class SuiNetwork {
  readonly client: SuiGrpcClient;
  snapshot: Snapshot = getSnapshot();

  private constructor(
    readonly url: string,
    readonly bank: Ed25519Keypair,
  ) {
    this.client = new SuiGrpcClient({ baseUrl: url, network: 'localnet' });
  }

  static async connectOrStart(
    resources: AsyncDisposableStack,
    options?: { readonly epochMs?: number },
  ): Promise<SuiNetwork> {
    const shared = process.env['ZKPAY_SUI_LOCALNET'];
    if (options?.epochMs === undefined && shared !== undefined) {
      const info = JSON.parse(shared) as SuiConnectionInfo;
      const network = new SuiNetwork(info.url, Ed25519Keypair.fromSecretKey(info.bankSecretKey));
      network.setDeployment(info.registryId, info.packageId, info.rootId);
      return network;
    }
    return SuiNetwork.start(resources, options);
  }

  static async start(
    resources: AsyncDisposableStack,
    { epochMs = DAY_MS } = {},
  ): Promise<SuiNetwork> {
    const sui = findProgram({ name: 'sui', release: 'mainnet-v1.86.1', folder: '.local/bin' });
    const folder = await openTemporaryFolder(resources);
    await promisify(execFile)(sui, [
      ...['genesis', '--force', '--working-dir', folder],
      ...['--committee-size', '1', '--epoch-duration-ms', String(epochMs)],
    ]);
    const port = String(await findFreePort());
    await runInBackground(resources, sui, [
      ...['start', '--network.config', folder, '--fullnode-rpc-port', port],
    ]);
    const bank = await readFirstKey(join(folder, 'sui.keystore'));
    const network = new SuiNetwork(`http://127.0.0.1:${port}`, bank);
    await network.waitUntilReady();
    await network.deployContract();
    return network;
  }

  connectionInfo(): SuiConnectionInfo {
    const { anchor, packageId, rootId } = this.deployment;
    return {
      url: this.url,
      bankSecretKey: this.bank.getSecretKey(),
      packageId: packageId ?? '',
      rootId: rootId ?? '',
      registryId: anchor,
    };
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
    return { digest, listChanged, packageId: published?.objectId ?? '' };
  }

  async waitFor(digest: string): Promise<void> {
    await this.client.core.waitForTransaction({ digest, pollSchedule: [0, 50] });
  }

  async pay(...payments: readonly Money[]): Promise<void> {
    const transaction = new Transaction();
    for (const { to, coins = [], partyCoins = [], balance = 0n, coin } of payments) {
      const source = coin === undefined ? transaction.gas : transaction.object(coin.supply);
      for (let start = 0; start < coins.length; start += MOST_ARGUMENTS) {
        const amounts = coins.slice(start, start + MOST_ARGUMENTS);
        const made = transaction.splitCoins(source, amounts);
        transaction.transferObjects(
          amounts.map((_, index) => made[index] ?? made),
          to,
        );
      }
      for (let start = 0; start < partyCoins.length; start += MOST_ARGUMENTS) {
        const amounts = partyCoins.slice(start, start + MOST_ARGUMENTS);
        const made = transaction.splitCoins(source, amounts);
        for (let index = 0; index < amounts.length; index += 1) {
          const party = transaction.moveCall({
            target: '0x2::party::single_owner',
            arguments: [transaction.pure.address(to)],
          });
          transaction.moveCall({
            target: '0x2::transfer::public_party_transfer',
            typeArguments: [`0x2::coin::Coin<${coin?.type ?? SUI_NATIVE_COIN_TYPE}>`],
            arguments: [made[index] ?? made, party],
          });
        }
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

  async findFeesField(coinType: string): Promise<string> {
    const { anchor, packageId = '' } = this.deployment;
    const { dynamicFields } = await this.client.core.listDynamicFields({ parentId: anchor });
    const type = `${packageId}::deposit::FeesKey<${coinType}>`;
    const found = dynamicFields.find(({ name }) => name.type === type);
    if (found === undefined) throw new Error(`The Registry holds no fees in ${coinType}`);
    return found.fieldId;
  }

  async collectFees(coinType: string): Promise<string> {
    const { anchor, packageId = '' } = this.deployment;
    const owner = this.bank.toSuiAddress();
    const { objects } = await this.client.core.listOwnedObjects({
      owner,
      type: `${packageId}::deposit::FeeCollectorCap`,
    });
    const [cap = ''] = objects.map(({ objectId }) => objectId);
    const transaction = new Transaction();
    const fees = transaction.moveCall({
      target: `${packageId}::deposit::collect_fees`,
      typeArguments: [coinType],
      arguments: [transaction.object(anchor), transaction.object(cap)],
    });
    transaction.transferObjects([fees], owner);
    return (await this.run(transaction)).digest;
  }

  async readBalance(owner: string, coinType: string = SUI_NATIVE_COIN_TYPE) {
    const { balance } = await this.client.core.getBalance({ owner, coinType });
    return { inCoins: BigInt(balance.coinBalance), inBalance: BigInt(balance.addressBalance) };
  }

  async countCoins(owner: string): Promise<number> {
    return (await this.client.core.listCoins({ owner, limit: 1_000 })).objects.length;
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
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const { inCoins } = await this.readBalance(this.bank.toSuiAddress());
        if (inCoins > 0n) return;
      } catch (error) {
        lastError = error;
      }
      await wait(200);
    }
    throw new Error(`The Sui local node was not ready within ${String(READY_WITHIN_MS)}ms`, {
      cause: lastError,
    });
  }

  private setDeployment(anchor: string, packageId: string, rootId: string): void {
    const { schemeDeployments } = this.snapshot;
    this.snapshot = {
      ...this.snapshot,
      schemeDeployments: schemeDeployments.map((deployment) =>
        deployment.caip2 === NETWORK
          ? { ...deployment, anchor, packageId, rootId, registries: [anchor] }
          : deployment,
      ),
    };
  }

  private async deployContract(): Promise<void> {
    const publish = buildImmutablePublishTx(this.bank.toSuiAddress());
    const { packageId, listChanged } = await this.run(publish);
    const [rootId = ''] = listChanged(/::deposit::Root$/);
    const [anchor = ''] = listChanged(/::deposit::Registry$/);
    this.setDeployment(anchor, packageId, rootId);
  }

  async createRegistry(): Promise<string> {
    const { packageId = '', rootId = '' } = this.deployment;
    const owner = this.bank.toSuiAddress();
    const { objects } = await this.client.core.listOwnedObjects({
      owner,
      type: `${packageId}::deposit::FeeCollectorCap`,
    });
    const [feeCollectorCapId = ''] = objects.map(({ objectId }) => objectId);
    const tx = buildCreateRegistryTx({ packageId, rootId, feeCollectorCapId, sender: owner });
    const { listChanged } = await this.run(tx);
    const [registryId = ''] = listChanged(/::deposit::Registry$/);
    if (registryId === '') throw new Error('create_registry created no Registry object');
    return registryId;
  }
}

async function readFirstKey(keystore: string): Promise<Ed25519Keypair> {
  const [first = ''] = JSON.parse(await readFile(keystore, 'utf8')) as string[];
  return Ed25519Keypair.fromSecretKey(Buffer.from(first, 'base64').subarray(1));
}
