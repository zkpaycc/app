import { FamilyList } from '@app/domain';
import type { ChainFact, FamilyAdapter, MonitorFamilyInput } from './adapter.js';
import { listEvmFacts } from './evm-facts.js';
import { createEvmAdapter } from './evm.js';
import { createSolanaAdapter } from './solana.js';
import { createSuiAdapter } from './sui.js';

export interface MonitorFamilyFactory {
  readonly family: string;
  createAdapter(input: MonitorFamilyInput): FamilyAdapter;
  listFacts?(input: MonitorFamilyInput): readonly ChainFact[];
}

export const MONITOR_FAMILIES = new FamilyList<MonitorFamilyFactory>({
  eip155: { family: 'eip155', createAdapter: createEvmAdapter, listFacts: listEvmFacts },
  solana: { family: 'solana', createAdapter: createSolanaAdapter },
  sui: { family: 'sui', createAdapter: createSuiAdapter },
});
