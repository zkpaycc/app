import type { RpcProviderPool } from '@app/chain';
import { cleanForeignText } from '@app/domain';
import type { SuiClientTypes } from '@mysten/sui/client';
import { schemeConstants } from '@zkpay/sdk/sui';
import { isSuiSweepConflict } from '@zkpay/sdk/sui/sweep';
import type { BroadcastResult } from '../broadcast.js';
import { SuiNodes, SuiNotFoundError } from './sui-nodes.js';
import type { Coin, SharedObject, SuiContract } from './sui-package.js';
import { decodeSigned } from './sui-transaction.js';

const EXECUTION = { effects: true, events: true } as const;
const COIN_PAGE_SIZE = 1_000;
const MAX_COIN_PAGES = 20;

export interface Execution {
  readonly error: string | null;
  /** Somebody else was faster with a coin or with the address balance. */
  readonly isConflict: boolean;
  readonly isCancelledForCongestion: boolean;
  /** Before the rebate is taken off. */
  readonly gasUsed: bigint;
  readonly rebate: bigint;
  readonly events: readonly SuiClientTypes.Event[];
}

type ExecutionResult =
  | SuiClientTypes.TransactionResult<typeof EXECUTION>
  | SuiClientTypes.SimulateTransactionResult<typeof EXECUTION>;

interface Deployment {
  readonly chain: string;
  readonly contract: SuiContract;
}

export class SuiChain {
  private readonly nodes: SuiNodes;
  private deployment: Deployment | undefined;

  constructor(
    pool: RpcProviderPool,
    private readonly ids: { readonly packageId: string; readonly registryId: string },
  ) {
    this.nodes = new SuiNodes(pool);
  }

  async readDeployment(): Promise<Deployment> {
    const { packageId, registryId } = this.ids;
    const { accumulatorRootObjectId } = schemeConstants();
    this.deployment ??= await this.nodes.read('getObjects', async ({ core }, signal) => {
      const { chainIdentifier } = await core.getChainIdentifier({ signal });
      const { objects } = await core.getObjects({
        objectIds: [registryId, accumulatorRootObjectId],
        signal,
      });
      const [registry, accumulatorRoot] = objects.map(sharedObjectOf);
      if (!registry || !accumulatorRoot) throw new Error('Objects are missing');
      return { chain: chainIdentifier, contract: { packageId, registry, accumulatorRoot } };
    });
    return this.deployment;
  }

  readEpoch(): Promise<{ readonly epoch: bigint; readonly gasPrice: bigint }> {
    return this.nodes.read('getEpoch', async ({ ledgerService }, signal) => {
      const { response } = await ledgerService.getEpoch(
        { readMask: { paths: ['epoch', 'reference_gas_price'] } },
        { abort: signal },
      );
      const { epoch, referenceGasPrice } = response.epoch ?? {};
      if (epoch === undefined || referenceGasPrice === undefined) {
        throw new Error('The answer has no epoch or no gas price');
      }
      return { epoch, gasPrice: referenceGasPrice };
    });
  }

  readFunds(owner: string): Promise<{ readonly coins: bigint; readonly balance: bigint }> {
    return this.nodes.read('getBalance', async ({ core }, signal) => {
      const { balance } = await core.getBalance({ owner, signal });
      return { coins: BigInt(balance.coinBalance), balance: BigInt(balance.addressBalance) };
    });
  }

  readAddressBalance(owner: string, coinType: string): Promise<bigint> {
    return this.nodes.read('getBalance', async ({ core }, signal) => {
      const { balance } = await core.getBalance({ owner, coinType, signal });
      return BigInt(balance.addressBalance);
    });
  }

  /** Lists only `AddressOwner` coins, largest first, excluding unreceivable party coins. */
  listCoins(owner: string, coinType: string, limit: number): Promise<Coin[]> {
    return this.nodes.read('listCoins', async ({ core }, signal) => {
      const coins: Coin[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_COIN_PAGES; page += 1) {
        const response = await core.listCoins({
          owner,
          coinType,
          limit: COIN_PAGE_SIZE,
          cursor,
          signal,
        });
        for (const { objectId, version, digest, balance, owner: coinOwner } of response.objects) {
          if (coinOwner.$kind !== 'AddressOwner') continue;
          coins.push({ objectId, version, digest, balance: BigInt(balance) });
        }
        if (!response.hasNextPage || response.cursor === null) break;
        cursor = response.cursor;
      }
      coins.sort((a, b) => (a.balance > b.balance ? -1 : a.balance < b.balance ? 1 : 0));
      return coins.slice(0, limit);
    });
  }

  simulate(transaction: Uint8Array): Promise<Execution> {
    return this.nodes.read(
      'simulateTransaction',
      async ({ core }, signal) =>
        this.executionOf(
          await core.simulateTransaction({ transaction, include: EXECUTION, signal }),
        ),
      'simulation',
    );
  }

  /** The chain runs a transaction only once. Sent again, it answers with what came of it. */
  send(rawTx: Buffer): Promise<BroadcastResult<Execution>> {
    const signed = decodeSigned(rawTx);
    return this.nodes.broadcast(async ({ core }, signal) =>
      this.executionOf(await core.executeTransaction({ ...signed, include: EXECUTION, signal })),
    );
  }

  async findTransaction(digest: string): Promise<Execution | 'not_found' | 'unknown'> {
    try {
      return await this.nodes.read('getTransaction', async ({ core }, signal) =>
        this.executionOf(await core.getTransaction({ digest, include: EXECUTION, signal })),
      );
    } catch (error) {
      if (error instanceof SuiNotFoundError) return 'not_found';
      if (error instanceof Error && /NOT_FOUND/i.test(error.message)) return 'not_found';
      return 'unknown';
    }
  }

  private executionOf(result: ExecutionResult): Execution {
    const { status, effects, events } = result.Transaction ?? result.FailedTransaction;
    const { computationCost, storageCost, storageRebate } = effects.gasUsed;
    return {
      error: status.error && cleanForeignText(status.error.message),
      isConflict: isSuiSweepConflict(status.error),
      isCancelledForCongestion: status.error?.$kind === 'CongestedObjects',
      gasUsed: BigInt(computationCost) + BigInt(storageCost),
      rebate: BigInt(storageRebate),
      events,
    };
  }
}

function sharedObjectOf(object: SuiClientTypes.Object | Error): SharedObject {
  if (object instanceof Error) throw object;
  const { objectId, owner } = object;
  if (owner.$kind !== 'Shared') throw new Error(`${objectId} is no shared object`);
  return { objectId, initialSharedVersion: owner.Shared.initialSharedVersion };
}
