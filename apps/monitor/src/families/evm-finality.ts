import type { JsonRpcBatchItemResult, RpcProviderPool } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import type { BlockHeader, FinalityProver } from './adapter.js';
import { isBelow, toHeader, toHex, type RpcBlock } from './evm-rpc.js';

interface Finality {
  readonly tag: string;
  readonly depth: bigint;
  readonly reorgWindow: bigint;
}

/** Proves blocks by the finality tag or the depth that the registry names for the chain. */
export class EvmFinality implements FinalityProver {
  constructor(
    private readonly network: string,
    private readonly pool: RpcProviderPool,
    private readonly registry: RegistryClient,
  ) {}

  async finalHeight(atLeast: bigint): Promise<bigint> {
    const { tag, depth } = this.finality();
    const { value: block } = await this.pool.jsonRpc<RpcBlock | null>(
      'eth_getBlockByNumber',
      [tag, false],
      {
        methodClass: 'finality',
        isInconclusive: (answer) => isBelow((answer as RpcBlock | null)?.number, atLeast + depth),
      },
    );
    if (block === null) throw new Error(`No node of ${this.network} has a "${tag}" block`);
    return BigInt(block.number) - depth;
  }

  /**
   * Follows the parent hashes from the final head down to `height`, because a provider can answer
   * the parts of one request from nodes on different forks. That is left out for a height further
   * down than a reorg reaches, which is only asked for after a long outage.
   */
  async finalBlockHash(height: bigint): Promise<string> {
    const { tag, depth, reorgWindow } = this.finality();
    const [block, head] = await this.readHeaders(
      [toHex(height), tag],
      ([first, last]) => first?.number === height && !!last && last.number - depth >= height,
    );
    if (!block || !head) throw new Error(`Block ${height.toString(10)} is missing`);
    if (head.number - depth - height > reorgWindow) return block.hash;
    return this.followParents(head, height);
  }

  private finality(): Finality {
    const finality = this.registry.getNetwork(this.network)?.finality;
    const reorgWindow = BigInt(finality?.reorgWindow ?? 0);
    if (finality?.kind === 'tag' && typeof finality.value === 'string') {
      return { tag: finality.value, depth: 0n, reorgWindow };
    }
    if (finality?.kind === 'depth' && typeof finality.value === 'number') {
      return { tag: 'latest', depth: BigInt(finality.value), reorgWindow };
    }
    throw new Error(`No finality policy is known for ${this.network}`);
  }

  private async followParents(head: BlockHeader, height: bigint): Promise<string> {
    const batchSize = this.pool.getMaxBatchSize();
    let child = head;
    while (child.number > height + 1n) {
      const count = Math.min(batchSize, Number(child.number - height - 1n));
      const heights = Array.from({ length: count }, (_, i) => child.number - 1n - BigInt(i));
      const parents = await this.readHeaders(heights.map(toHex), (headers) =>
        headers.every((header) => header !== null),
      );
      for (const parent of parents) {
        if (parent?.hash !== child.parentHash) {
          throw new Error(`The final chain of ${this.network} was read from different forks`);
        }
        child = parent;
      }
    }
    return child.number === height ? child.hash : child.parentHash;
  }

  private async readHeaders(
    tags: readonly string[],
    isValid: (headers: readonly (BlockHeader | null)[]) => boolean,
  ): Promise<readonly (BlockHeader | null)[]> {
    const { results } = await this.pool.jsonRpcBatch<RpcBlock | null>(
      tags.map((tag) => ({ method: 'eth_getBlockByNumber', params: [tag, false] })),
      { methodClass: 'finality' },
      (answers) => isValid(answers.map(readHeader)),
    );
    return results.map(readHeader);
  }
}

function readHeader(answer: JsonRpcBatchItemResult<RpcBlock | null>): BlockHeader | null {
  return answer.ok && answer.result !== null ? toHeader(answer.result) : null;
}
