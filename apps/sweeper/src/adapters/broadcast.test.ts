import { NodeRefusedError } from '@app/chain';
import { describe, expect, it } from 'vitest';
import { providerAt } from '../../../../test/provider-at.js';
import { broadcast } from './broadcast.js';

type Node = () => Promise<string>;

const takesIt: Node = () => Promise.resolve('taken');
const refusesIt: Node = () => Promise.reject(new NodeRefusedError('underpriced'));
const isDown: Node = () => Promise.reject(new Error('connection refused'));
const hangs: Node = () => new Promise(() => {});

describe('broadcast', () => {
  function send(...nodes: readonly Node[]) {
    const providers = nodes.map((_, index) =>
      providerAt('http://node.example', { name: `node-${String(index)}` }),
    );
    return broadcast(
      providers,
      (provider) => nodes[providers.indexOf(provider)]?.() ?? Promise.reject(new Error('no node')),
    );
  }

  it('is accepted as soon as one node takes it, with the answer of that node', async () => {
    expect(await send(refusesIt, isDown, hangs, takesIt)).toEqual({
      reception: 'accepted',
      answer: 'taken',
    });
  });

  it('is refused when a node says no and none takes it, whether or not the others answer', async () => {
    expect(await send(refusesIt, isDown)).toMatchObject({
      reception: 'refused',
      reason: 'node-0: underpriced; node-1: connection refused',
    });
  });

  it('is unclear when no node answers', async () => {
    expect(await send(isDown, isDown)).toMatchObject({
      reception: 'unclear',
      reason: 'node-0: connection refused; node-1: connection refused',
    });
  });
});
