import type { FinalityProver } from './adapter.js';
import { PROOF_READ, type SolanaBlockRpc } from './solana-rpc.js';

/** How far above a skipped slot to look for the next block. */
const SKIPPED_SLOT_LOOKAHEAD = 100;

export class SolanaFinality implements FinalityProver {
  constructor(private readonly rpc: SolanaBlockRpc) {}

  finalHeight(atLeast: bigint): Promise<bigint> {
    return this.rpc.readSlot(PROOF_READ, atLeast);
  }

  async finalBlockHash(slot: bigint): Promise<string | null> {
    try {
      return (await this.rpc.getBlock(slot, 'none', PROOF_READ)).blockhash;
    } catch (err) {
      return this.readFinalHashFromNextBlock(slot, err);
    }
  }

  /** A node answers alike for a skipped slot and for a block it lacks; the next block's parent tells. */
  private async readFinalHashFromNextBlock(slot: bigint, unread: unknown): Promise<string | null> {
    const from = slot + 1n;
    const [next] = await this.rpc.listSlots(from, from + BigInt(SKIPPED_SLOT_LOOKAHEAD), PROOF_READ);
    if (next === undefined) throw unread;
    const { parentSlot, previousBlockhash } = await this.rpc.getBlock(next, 'none', PROOF_READ);
    if (parentSlot > Number(slot)) throw unread;
    return parentSlot === Number(slot) ? previousBlockhash : null;
  }
}
