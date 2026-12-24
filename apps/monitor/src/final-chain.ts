import type { BlockRef, FamilyAdapter } from './families/adapter.js';

/** Blocks without a link to each other are read together, as there can be many of them. */
const READS_AT_ONCE = 8;

export interface StoredBlock {
  readonly height: bigint;
  readonly hash: string;
}

export interface LinkedBlock extends StoredBlock {
  readonly parentHash: string;
}

declare const onFinalChain: unique symbol;

/** A block proven to be on the final chain. Only `proveFinal` makes one, and only these are confirmed. */
export interface FinalBlock extends StoredBlock {
  readonly [onFinalChain]: true;
}

export interface UnprovenBlock extends StoredBlock {
  readonly reason: string;
}

export interface FinalityProof {
  readonly final: readonly FinalBlock[];
  /** The final chain has another block, or none, at these heights. */
  readonly orphaned: readonly StoredBlock[];
  /** No node could tell; lowest first. */
  readonly unknown: readonly UnprovenBlock[];
}

type ReadFinalHash = (height: bigint) => Promise<string | null>;

/**
 * Reads hashes of the final chain. A final head that came with its hash answers for its own height,
 * which takes no request and leaves no room for two nodes to answer from different forks.
 */
export function finalHashReader(
  { finalBlockHash }: Pick<FamilyAdapter, 'finalBlockHash'>,
  finalHead: BlockRef,
): ReadFinalHash | null {
  if (finalBlockHash === null) return null;
  return (height) =>
    height === finalHead.number && finalHead.hash.length > 0
      ? Promise.resolve(finalHead.hash)
      : finalBlockHash(height);
}

/**
 * Finds out which of `blocks` are on the final chain. A block that `links` connect to a proven one
 * by parent hashes is proven with it, so one read covers everything below it down to the next gap.
 */
export async function proveFinal(
  readFinalHash: ReadFinalHash | null,
  blocks: readonly StoredBlock[],
  links: readonly LinkedBlock[],
): Promise<FinalityProof> {
  if (readFinalHash === null) {
    return { final: blocks as readonly FinalBlock[], orphaned: [], unknown: [] };
  }

  const parentOf = parentsByHash(links);
  const finalHashes = new Set<string>();
  const final: FinalBlock[] = [];
  const orphaned: StoredBlock[] = [];
  const unknown: UnprovenBlock[] = [];

  let open = highestFirst([...new Map(blocks.map((block) => [block.hash, block])).values()]);
  while (open.length > 0) {
    const asked = new Set(withoutLinkedOnes(open, parentOf).slice(0, READS_AT_ONCE));
    await Promise.all(
      [...asked].map(async (block) => {
        try {
          const finalHash = await readFinalHash(block.height);
          if (finalHash === block.hash) addWithAncestors(finalHashes, block.hash, parentOf);
          else orphaned.push(block);
        } catch (err) {
          unknown.push({ ...block, reason: err instanceof Error ? err.message : String(err) });
        }
      }),
    );
    final.push(...(open.filter(({ hash }) => finalHashes.has(hash)) as FinalBlock[]));
    open = open.filter((block) => !finalHashes.has(block.hash) && !asked.has(block));
  }
  return { final, orphaned, unknown: highestFirst(unknown).reverse() };
}

/** The top block of each run that is linked by parent hashes. */
export function topsOfRuns(blocks: readonly LinkedBlock[]): StoredBlock[] {
  return withoutLinkedOnes(highestFirst(blocks), parentsByHash(blocks));
}

function parentsByHash(blocks: readonly LinkedBlock[]): Map<string, string> {
  return new Map(blocks.map(({ hash, parentHash }) => [hash, parentHash]));
}

/** The blocks no other one of `blocks`, highest first, would prove along with itself. */
function withoutLinkedOnes(
  blocks: readonly StoredBlock[],
  parentOf: ReadonlyMap<string, string>,
): StoredBlock[] {
  const linked = new Set<string>();
  return blocks.filter(({ hash }) => {
    if (linked.has(hash)) return false;
    addWithAncestors(linked, hash, parentOf);
    return true;
  });
}

/** The blocks of `stored` that lead up to `head` by parent hashes, `head` included, highest first. */
export function listAncestry(
  { height, hash }: { readonly height: bigint; readonly hash: string | null },
  stored: readonly LinkedBlock[],
): LinkedBlock[] {
  if (hash === null) return [];
  const byHash = new Map(stored.map((block) => [block.hash, block]));
  const ancestry: LinkedBlock[] = [];
  let next: LinkedBlock | undefined = byHash.get(hash) ?? { height, hash, parentHash: '' };
  while (next !== undefined) {
    ancestry.push(next);
    const parent = byHash.get(next.parentHash);
    next = parent !== undefined && parent.height < next.height ? parent : undefined;
  }
  return ancestry;
}

/** The highest proven block of `ancestry` with nothing unknown between it and `lastFinal`. */
export function highestSettled(
  { final, unknown }: FinalityProof,
  ancestry: readonly LinkedBlock[],
  lastFinal: bigint,
): FinalBlock | undefined {
  const lowestUnknown = unknown.find(({ height }) => height > lastFinal)?.height;
  const own = new Set(ancestry.map(({ hash }) => hash));
  return highestFirst(final).find(
    ({ height, hash }) =>
      height > lastFinal && own.has(hash) && (lowestUnknown === undefined || height < lowestUnknown),
  );
}

function highestFirst<T extends StoredBlock>(blocks: readonly T[]): T[] {
  return [...blocks].sort((a, b) => (a.height < b.height ? 1 : a.height > b.height ? -1 : 0));
}

function addWithAncestors(
  hashes: Set<string>,
  from: string,
  parentOf: ReadonlyMap<string, string>,
): void {
  let hash: string | undefined = from;
  while (hash !== undefined && !hashes.has(hash)) {
    hashes.add(hash);
    hash = parentOf.get(hash);
  }
}
