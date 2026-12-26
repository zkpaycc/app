import { createRegistryClient, getSnapshot, type SchemeDeployment } from '@zkpay/registry';
import { parseSolanaAddress } from '@zkpay/sdk/solana';
import { describe, expect, it } from 'vitest';
import { deployedAnchors } from './create-sweeper.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

describe('deployedAnchors', () => {
  const snapshot = getSnapshot();
  const program = snapshot.schemeDeployments.find(({ caip2 }) => caip2 === NETWORK)?.anchor ?? '';

  function anchorsWith(change: Partial<SchemeDeployment>): readonly Buffer[] {
    const registry = createRegistryClient({
      ...snapshot,
      schemeDeployments: snapshot.schemeDeployments.map((deployment) =>
        deployment.caip2 === NETWORK ? { ...deployment, ...change } : deployment,
      ),
    });
    return deployedAnchors(registry, NETWORK);
  }

  it('names the contracts of the network as payment ids do', () => {
    expect(anchorsWith({})).toEqual([Buffer.from(parseSolanaAddress(program))]);
  });

  it('keeps a contract that no new payment uses, as old ones may still be paid', () => {
    expect(anchorsWith({ status: 'issuance-closed' })).toHaveLength(1);
  });

  it('leaves out a contract that is only planned', () => {
    expect(anchorsWith({ status: 'planned', anchor: 'TBD-SOL' })).toEqual([]);
  });
});
