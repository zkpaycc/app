import { base58 } from '@scure/base';
import { CuckooFilter, hashKey } from './cuckoo-filter.js';
import type { CuckooFilterMessage } from './messages.js';

const FIRST_TABLE_CAPACITY = 50_000;

/**
 * The accounts to receive transactions for. It holds no addresses, only what the provider needs to
 * match them, and grows by adding a table twice the size of the last one.
 */
export class AccountFilter {
  private readonly tables: CuckooFilter[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private nextCapacity = FIRST_TABLE_CAPACITY) {}

  add(address: string): void {
    const key = hashKey(base58.decode(address));
    if (this.tables.some((table) => table.has(key))) return;
    if (this.tables.at(-1)?.add(key) !== true) this.addTable().add(key);
    for (const listener of this.listeners) listener();
  }

  toMessages(): CuckooFilterMessage[] {
    return this.tables.map((table) => table.toMessage());
  }

  /** Calls back after every change until the returned function is called. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private addTable(): CuckooFilter {
    const table = new CuckooFilter(this.nextCapacity);
    this.nextCapacity *= 2;
    this.tables.push(table);
    return table;
  }
}
