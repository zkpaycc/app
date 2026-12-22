import type { ProviderEntry, RpcProviderPool } from '@app/chain';
import type { BackendFamily, PerFamily } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type { DualSourcePriceReader } from '../economics.js';
import type { FamilySweepExecutor } from '../executors/contract.js';
import { EvmSweepExecutor, type EvmSweeperNetworkConfig } from '../executors/evm.js';
import { SolanaSweepExecutor, SuiSweepExecutor } from '../executors/solana-and-sui.js';

export interface CreateSweepExecutorInput {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly redisUrl?: string;
  readonly pool: RpcProviderPool;
  readonly providers: readonly ProviderEntry[];
  readonly registry: RegistryClient;
  readonly signingService: SigningService;
  readonly margin: number;
  readonly priceReader?: DualSourcePriceReader;
  readonly evmNetworkConfigs?: Readonly<Record<string, EvmSweeperNetworkConfig>>;
}

export interface SweeperFamilyFactory {
  readonly family: string;
  createExecutor(input: CreateSweepExecutorInput): FamilySweepExecutor | undefined;
}

/**
 * Exhaustive compile-time registry of sweeper executor factories.
 * Adding a new entry to `BACKEND_FAMILIES` causes `tsc` to require its sweeper factory here.
 */
export const BUILTIN_SWEEPER_FAMILIES: PerFamily<
  Readonly<Record<BackendFamily, SweeperFamilyFactory>>
> = Object.freeze({
  eip155: {
    family: 'eip155',
    createExecutor(input) {
      const cfg: EvmSweeperNetworkConfig =
        input.evmNetworkConfigs?.[input.network] ?? {
          network: input.network,
          maxFeePerGasWei: 500_000_000_000n,
          priorityFeeFloorWei: 1_000_000n,
          priorityFeeCapWei: 50_000_000_000n,
          bumpAfterMs: 30_000,
          margin: input.margin,
          broadcastUrls: input.providers.map((p) => p.url),
        };
      return new EvmSweepExecutor({
        dataSource: input.dataSource,
        redis: input.redis,
        pool: input.pool,
        registry: input.registry,
        signingService: input.signingService,
        config: cfg,
        ...(input.priceReader !== undefined ? { priceReader: input.priceReader } : {}),
      });
    },
  },
  solana: {
    family: 'solana',
    createExecutor(input) {
      return new SolanaSweepExecutor({
        network: input.network,
        dataSource: input.dataSource,
        redis: input.redis,
        ...(input.redisUrl !== undefined ? { redisUrl: input.redisUrl } : {}),
        pool: input.pool,
        registry: input.registry,
        signingService: input.signingService,
        margin: input.margin,
        ...(input.priceReader !== undefined ? { priceReader: input.priceReader } : {}),
      });
    },
  },
  sui: {
    family: 'sui',
    createExecutor(input) {
      return new SuiSweepExecutor({
        network: input.network,
        dataSource: input.dataSource,
        redis: input.redis,
        pool: input.pool,
        registry: input.registry,
        signingService: input.signingService,
        margin: input.margin,
        ...(input.priceReader !== undefined ? { priceReader: input.priceReader } : {}),
      });
    },
  },
});

const dynamicSweeperFamilies = new Map<string, SweeperFamilyFactory>();

/**
 * Registers an extension `SweeperFamilyFactory` at runtime (for plugin families and tests).
 * Returns a cleanup callback that restores prior state.
 */
export function registerSweeperFamily(factory: SweeperFamilyFactory): () => void {
  if (factory.family in BUILTIN_SWEEPER_FAMILIES) {
    throw new RangeError(`Cannot override built-in sweeper family "${factory.family}"`);
  }
  const previous = dynamicSweeperFamilies.get(factory.family);
  dynamicSweeperFamilies.set(factory.family, factory);
  return () => {
    if (previous === undefined) {
      dynamicSweeperFamilies.delete(factory.family);
    } else {
      dynamicSweeperFamilies.set(factory.family, previous);
    }
  };
}

export function getSweeperFamily(family: string): SweeperFamilyFactory | undefined {
  return (
    (BUILTIN_SWEEPER_FAMILIES as Readonly<Record<string, SweeperFamilyFactory>>)[family] ??
    dynamicSweeperFamilies.get(family)
  );
}

export function createSweepExecutor(
  family: string,
  input: CreateSweepExecutorInput,
): FamilySweepExecutor | undefined {
  return getSweeperFamily(family)?.createExecutor(input);
}
