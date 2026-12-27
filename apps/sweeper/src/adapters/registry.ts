import { FamilyList } from '@app/domain';
import type { SweepAdapterFactory } from '../core/adapter.js';
import { EvmSweepAdapter } from './evm/evm-adapter.js';
import { SolanaSweepAdapter } from './solana/solana-adapter.js';
import { SuiSweepAdapter } from './sui/sui-adapter.js';

export const SWEEPER_FAMILIES = new FamilyList<SweepAdapterFactory>({
  eip155: { family: 'eip155', createAdapter: (options) => new EvmSweepAdapter(options) },
  solana: { family: 'solana', createAdapter: (options) => new SolanaSweepAdapter(options) },
  sui: { family: 'sui', createAdapter: (options) => new SuiSweepAdapter(options) },
});
