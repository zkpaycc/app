import { createLogger } from '@app/domain';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkChainFacts } from './chain-watch.js';
import type { ChainFact } from './families/adapter.js';

describe('checkChainFacts', () => {
  let lines: Record<string, unknown>[];

  beforeEach(() => {
    lines = [];
  });

  function check(...facts: ChainFact[]): Promise<void> {
    const logger = createLogger('chain-watch', {
      sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    });
    return checkChainFacts([{ network: 'eip155:8453', facts }], logger);
  }

  it('says what the chain does when the registry says something else', async () => {
    await check({ name: 'eip8037Rules', expected: false, read: () => Promise.resolve(true) });
    expect(lines).toMatchObject([
      {
        severity: 'ERROR',
        message: 'chain_watch_mismatch',
        network: 'eip155:8453',
        fact: 'eip8037Rules',
        expected: false,
        observed: true,
      },
    ]);
  });

  it('warns about a fact that no node could tell, and goes on with the next one', async () => {
    const unread = () => Promise.reject(new Error('refused'));
    await check(
      { name: 'eip8037Rules', expected: false, read: unread },
      { name: 'nickProxy', expected: 'present', read: () => Promise.resolve('present') },
    );
    expect(lines).toMatchObject([
      {
        severity: 'WARNING',
        message: 'chain_watch_unchecked',
        fact: 'eip8037Rules',
        error: { message: 'refused' },
      },
      { severity: 'INFO', message: 'chain_watch_ok', fact: 'nickProxy', observed: 'present' },
    ]);
  });
});
