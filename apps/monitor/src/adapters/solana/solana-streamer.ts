import { AccountFilter, type YellowstoneBlock, type YellowstoneClient } from '@app/chain';
import type {
  AddressFeed,
  BlockData,
  BlockHeader,
  BlockStreamer,
  StreamSession,
} from '../../core/adapter.js';
import { listBalanceChanges } from './solana-balances.js';
import type { SolanaRecordReader } from './solana-records.js';
import { readSolanaSweeps } from './solana-sweeps.js';

/** Covers addresses registered by a transaction that was still open at the last look, and clock skew. */
const ADDRESS_OVERLAP_MS = 60_000;

/**
 * Follows a filtered gRPC stream carrying every header and only the transactions that touch a
 * watched address, a token account it owns, or the settlement program.
 */
export class SolanaStreamer implements BlockStreamer {
  private readonly accounts = new AccountFilter();
  private accountsKnownUntil = new Date(0);

  constructor(
    private readonly yellowstone: YellowstoneClient,
    private readonly records: SolanaRecordReader,
    private readonly programIds: ReadonlySet<string>,
  ) {
    for (const programId of programIds) this.accounts.add(programId);
  }

  async stream({ signal, addresses, resumeAfter, onBlock }: StreamSession): Promise<void> {
    await this.addNewAccounts(addresses);
    await this.yellowstone.subscribe({
      signal,
      accounts: this.accounts,
      resumeAfter,
      refreshAccounts: () => this.addNewAccounts(addresses),
      onBlock: async (block) => {
        await onBlock(this.readStreamedBlock(block));
      },
    });
  }

  private async addNewAccounts(addresses: AddressFeed): Promise<void> {
    const now = Date.now();
    for await (const page of addresses.addressPages(this.accountsKnownUntil)) {
      for (const address of page) this.accounts.add(address);
    }
    this.accountsKnownUntil = new Date(now - ADDRESS_OVERLAP_MS);
  }

  private readStreamedBlock(block: YellowstoneBlock): BlockData {
    const header: BlockHeader = {
      number: block.slot,
      hash: block.blockhash,
      parentHash: block.parentBlockhash,
      parentNumber: block.parentSlot,
      time: block.time,
    };
    const transactions = block.transactions
      .filter(({ failed }) => !failed)
      .map((tx) => ({
        txHash: tx.signature,
        accountKeys: tx.accountKeys,
        changes: listBalanceChanges(tx),
        sweeps: readSolanaSweeps(tx, this.programIds),
      }));
    const scanned = this.records.read(header, transactions);
    return block.filterIsBehind ? { ...scanned, incomplete: true } : scanned;
  }
}
