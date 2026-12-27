import { finalityOf, type RpcProviderPool } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import { LRUCache } from 'lru-cache';
import type {
  BlockHeader,
  BlockId,
  FinalChain,
  FinalityProver,
  HeaderLookup,
} from '../../core/adapter.js';
import { ParentWalk } from './evm-parent-walk.js';
import { toHeader, type RpcBlock } from './evm-rpc.js';

const KEPT_WALKS = 1_000;

export class EvmFinality implements FinalityProver {
  private readonly earlierWalks = new LRUCache<string, BlockId>({ max: KEPT_WALKS });

  constructor(
    private readonly network: string,
    private readonly pool: RpcProviderPool,
    private readonly registry: RegistryClient,
    private readonly confirmations?: number,
  ) {}

  async readFinalChain(atLeast: bigint, known: HeaderLookup): Promise<FinalChain> {
    const { tag, depth } = finalityOf(this.registry, this.network, this.confirmations);
    const head = await this.pool.jsonRpc(
      'eth_getBlockByNumber',
      [tag, false],
      {
        methodClass: 'finality',
        isInconclusive: (header) => header === null || header.number < atLeast + depth,
        best: (headers) => headers.reduce(higherOf),
      },
      (block: RpcBlock | null) => block && toHeader(block),
    );
    if (head === null) throw new Error(`No node of ${this.network} has a "${tag}" block`);
    const { pool, earlierWalks } = this;
    const walk = new ParentWalk(head, { pool, known, earlierWalks });
    return { height: head.number - depth, hashAt: (height) => walk.hashAt(height) };
  }
}

function higherOf(one: BlockHeader | null, other: BlockHeader | null): BlockHeader | null {
  if (one === null || other === null) return one ?? other;
  return one.number >= other.number ? one : other;
}
