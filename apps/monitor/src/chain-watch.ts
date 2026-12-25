import { setTimeout as sleep } from 'node:timers/promises';
import type { StructuredLogger } from '@app/domain';
import type { ChainFact } from './families/adapter.js';

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export interface WatchedChain {
  readonly network: string;
  readonly facts: readonly ChainFact[];
}

/** Checks the facts of every chain now and then once a day, as a fork of a chain can change them. */
export async function watchChains(
  chains: readonly WatchedChain[],
  logger: StructuredLogger,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    await checkChainFacts(chains, logger);
    await sleep(CHECK_INTERVAL_MS, undefined, { signal }).catch(() => {});
  }
}

export async function checkChainFacts(
  chains: readonly WatchedChain[],
  logger: StructuredLogger,
): Promise<void> {
  for (const { network, facts } of chains) {
    for (const { name: fact, expected, read } of facts) {
      try {
        const observed = await read();
        if (observed === expected) logger.info('chain_watch_ok', { network, fact, observed });
        else logger.error('chain_watch_mismatch', { network, fact, expected, observed });
      } catch (error) {
        logger.warn('chain_watch_unchecked', { network, fact, error });
      }
    }
  }
}
