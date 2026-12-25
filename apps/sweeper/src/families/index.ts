import { FamilyList } from '@app/domain';
import type { SweepExecutor, SweepExecutorOptions } from '../executors/contract.js';
import { EvmSweepExecutor } from '../executors/evm.js';
import { SolanaSweepExecutor } from '../executors/solana.js';
import { SuiSweepExecutor } from '../executors/sui.js';

export interface SweeperFamilyFactory {
  readonly family: string;
  createExecutor(options: SweepExecutorOptions): SweepExecutor;
}

export const SWEEPER_FAMILIES = new FamilyList<SweeperFamilyFactory>({
  eip155: { family: 'eip155', createExecutor: (options) => new EvmSweepExecutor(options) },
  solana: { family: 'solana', createExecutor: (options) => new SolanaSweepExecutor(options) },
  sui: { family: 'sui', createExecutor: (options) => new SuiSweepExecutor(options) },
});
