import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { minHeight, type BlockReader } from './block-reader.js';
import type {
  BlockRef,
  FamilyAdapter,
  ScannedBlock,
  WatchSet,
} from './families/adapter.js';
import { finalHashReader, proveFinal } from './final-chain.js';
import { ingestFinalBlocks, type MonitorLease } from './store.js';

export interface RescanOptions {
  readonly adapter: FamilyAdapter;
  readonly reader: BlockReader;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly watch: WatchSet;
  readonly registry: RegistryClient;
  readonly prefundSenders: ReadonlySet<string> | undefined;
  readonly windowSize: number;
}

/** Stores the blocks of `[from..to]` as confirmed. Throws at the first ones that cannot be read or proven final. */
export async function rescanFinalRange(
  options: RescanOptions,
  lease: MonitorLease,
  { from, to }: { readonly from: bigint; readonly to: bigint },
): Promise<{ readonly scannedBlocks: number }> {
  const { adapter, reader, dataSource, redis, watch, registry, prefundSenders } = options;
  const finalHead = await adapter.finalHead(await adapter.tip());
  if (to > finalHead.number) {
    throw new Error(`${adapter.network} is only final up to ${String(finalHead.number)}`);
  }

  let scannedBlocks = 0;
  let next = from;
  while (next <= to) {
    const end = minHeight(next + BigInt(options.windowSize) - 1n, to);
    const { frames, failure } = await reader.readPastSkippedHeights(next, end, finalHead.number);
    if (failure?.hasMoreToRead === true) continue;
    const last = frames.at(-1);
    if (last === undefined) {
      throw failure ?? new Error(`No node of ${adapter.network} lists a block from ${String(next)} on`);
    }
    const wanted = frames.filter(({ header }) => header.number <= to);
    await assertFinal(adapter, wanted, finalHead);
    await ingestFinalBlocks(dataSource, redis, {
      lease,
      frames: wanted,
      watch,
      registry,
      ...(prefundSenders !== undefined ? { prefundSenders } : {}),
    });
    scannedBlocks += wanted.length;
    next = last.header.number + 1n;
  }
  return { scannedBlocks };
}

async function assertFinal(
  adapter: FamilyAdapter,
  frames: readonly ScannedBlock[],
  finalHead: BlockRef,
): Promise<void> {
  const blocks = frames.map(({ header: { number, hash, parentHash } }) => ({
    height: number,
    hash,
    parentHash,
  }));
  const { final, unknown } = await proveFinal(finalHashReader(adapter, finalHead), blocks, blocks);
  const proven = new Set(final.map(({ hash }) => hash));
  const unproven = blocks.find(({ hash }) => !proven.has(hash));
  if (unproven === undefined) return;
  const reason = unknown.find(({ hash }) => hash === unproven.hash)?.reason ?? 'it has another one';
  throw new Error(
    `Block ${String(unproven.height)} of ${adapter.network} is not proven to be on the final chain: ${reason}`,
  );
}
