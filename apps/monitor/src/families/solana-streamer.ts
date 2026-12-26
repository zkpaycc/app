import { AccountFilter, type YellowstoneBlock, type YellowstoneClient } from '@app/chain';
import type {
  BlockHeader,
  BlockStreamer,
  PaymentLookup,
  ScannedBlock,
  StreamSession,
} from './adapter.js';
import { listBalanceChanges } from './solana-balances.js';
import type { SolanaRecordReader } from './solana-records.js';
import { readSolanaSweeps } from './solana-sweeps.js';

/** Covers payments whose transaction was still open at the last look, and clocks that differ. */
const ADDRESS_OVERLAP_MS = 60_000;

/**
 * Follows a filtered gRPC stream, which carries every header and only the transactions that touch a
 * deposit, a token account it owns or the sweep program.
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

  async stream({ signal, payments, resumeAfter, onBlock }: StreamSession): Promise<void> {
    await this.addNewAccounts(payments);
    await this.yellowstone.subscribe({
      signal,
      accounts: this.accounts,
      resumeAfter,
      refreshAccounts: () => this.addNewAccounts(payments),
      onBlock: async (block) => {
        await onBlock(await this.readStreamedBlock(block, payments));
      },
    });
  }

  private async addNewAccounts(payments: PaymentLookup): Promise<void> {
    const now = Date.now();
    for await (const page of payments.addressPages(this.accountsKnownUntil)) {
      for (const address of page) this.accounts.add(address);
    }
    this.accountsKnownUntil = new Date(now - ADDRESS_OVERLAP_MS);
  }

  private async readStreamedBlock(
    block: YellowstoneBlock,
    payments: PaymentLookup,
  ): Promise<ScannedBlock> {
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
    const scanned = await this.records.read(header, transactions, payments);
    return block.filterIsBehind ? { ...scanned, mayMissPayments: true } : scanned;
  }
}
