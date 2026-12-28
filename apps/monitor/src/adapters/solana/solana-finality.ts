import { finalityOf } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import type { FinalChain, FinalityProver } from '../../core/adapter.js';
import type { SolanaBlockRpc, SolanaReadOptions } from './solana-rpc.js';

/** How far above a skipped slot to look for the next block. */
const SKIPPED_SLOT_LOOKAHEAD = 100;

export class SolanaFinality implements FinalityProver {
  constructor(
    private readonly network: string,
    private readonly rpc: SolanaBlockRpc,
    private readonly registry: RegistryClient,
    private readonly confirmations?: number,
  ) {}

  async readFinalChain(atLeast: bigint): Promise<FinalChain> {
    const { tag, depth } = finalityOf(this.registry, this.network, this.confirmations);
    const readOptions: SolanaReadOptions = {
      commitment: depth > 0n || tag === 'confirmed' ? 'confirmed' : 'finalized',
      methodClass: 'finality',
    };
    const tip = await this.rpc.readSlot(readOptions, atLeast + depth);
    const height = tip > depth ? tip - depth : 0n;
    return { height, hashAt: (slot) => this.readFinalHash(slot, readOptions) };
  }

  private async readFinalHash(slot: bigint, options: SolanaReadOptions): Promise<string | null> {
    try {
      return (await this.rpc.readFinalBlockId(slot, options)).blockhash;
    } catch (err) {
      return this.readFinalHashFromNextBlock(slot, options, err);
    }
  }

  /** A node answers alike for a skipped slot and for a block it lacks; the next block's parent tells. */
  private async readFinalHashFromNextBlock(
    slot: bigint,
    options: SolanaReadOptions,
    unread: unknown,
  ): Promise<string | null> {
    const from = slot + 1n;
    const [next] = await this.rpc.listSlots(
      from,
      from + BigInt(SKIPPED_SLOT_LOOKAHEAD),
      options,
    );
    if (next === undefined) throw unread;
    const { parentSlot, previousBlockhash } = await this.rpc.readFinalBlockId(next, options);
    if (parentSlot > Number(slot)) throw unread;
    return parentSlot === Number(slot) ? previousBlockhash : null;
  }
}
