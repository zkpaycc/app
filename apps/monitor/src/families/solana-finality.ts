import type { FinalChain, FinalityProver } from './adapter.js';
import { PROOF_READ, type SolanaBlockRpc } from './solana-rpc.js';

/** How far above a skipped slot to look for the next block. */
const SKIPPED_SLOT_LOOKAHEAD = 100;

export class SolanaFinality implements FinalityProver {
  constructor(private readonly rpc: SolanaBlockRpc) {}

  async readFinalChain(atLeast: bigint): Promise<FinalChain> {
    const height = await this.rpc.readSlot(PROOF_READ, atLeast);
    return { height, hashAt: (slot) => this.readFinalHash(slot) };
  }

  private async readFinalHash(slot: bigint): Promise<string | null> {
    try {
      return (await this.rpc.readFinalBlockId(slot)).blockhash;
    } catch (err) {
      return this.readFinalHashFromNextBlock(slot, err);
    }
  }

  /** A node answers alike for a skipped slot and for a block it lacks; the next block's parent tells. */
  private async readFinalHashFromNextBlock(slot: bigint, unread: unknown): Promise<string | null> {
    const from = slot + 1n;
    const [next] = await this.rpc.listSlots(
      from,
      from + BigInt(SKIPPED_SLOT_LOOKAHEAD),
      PROOF_READ,
    );
    if (next === undefined) throw unread;
    const { parentSlot, previousBlockhash } = await this.rpc.readFinalBlockId(next);
    if (parentSlot > Number(slot)) throw unread;
    return parentSlot === Number(slot) ? previousBlockhash : null;
  }
}
