import type { BackendFamily } from './contract.js';

interface OfFamily {
  readonly family: string;
}

export class FamilyList<Entry extends OfFamily> {
  private readonly entries = new Map<string, Entry>();

  constructor(entries: Readonly<Record<BackendFamily, Entry>>) {
    for (const [name, entry] of Object.entries(entries)) {
      if (entry.family !== name) {
        throw new RangeError(`The entry for "${name}" is for "${entry.family}"`);
      }
      this.entries.set(name, entry);
    }
  }

  get(family: string): Entry | undefined {
    return this.entries.get(family);
  }

  all(): readonly Entry[] {
    return [...this.entries.values()];
  }

  /** Returns a function that takes the family out again. */
  add(entry: Entry): () => void {
    const { family } = entry;
    if (this.entries.has(family)) throw new RangeError(`There is an entry for "${family}" already`);
    this.entries.set(family, entry);
    return () => {
      this.entries.delete(family);
    };
  }
}
