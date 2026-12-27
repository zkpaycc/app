import { FamilyList } from '@app/domain';
import type { BlockAdapterFactory } from '../core/adapter.js';
import { createEvmAdapter } from './evm/evm-adapter.js';
import { listEvmFacts } from './evm/evm-facts.js';
import { createSolanaAdapter } from './solana/solana-adapter.js';
import { createSuiAdapter } from './sui/sui-adapter.js';

export const MONITOR_FAMILIES = new FamilyList<BlockAdapterFactory>({
  eip155: { family: 'eip155', createAdapter: createEvmAdapter, listFacts: listEvmFacts },
  solana: { family: 'solana', createAdapter: createSolanaAdapter },
  sui: { family: 'sui', createAdapter: createSuiAdapter },
});
