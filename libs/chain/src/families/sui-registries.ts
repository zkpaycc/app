import { randomInt } from 'node:crypto';
import { UnsupportedAnchorError, type SuiReader } from '@zkpay/core';
import type { StructuredLogger } from '@app/domain';
import { activeAnchors, type SchemeDeployment } from '@zkpay/registry';
import {
  deriveSuiRegistryId,
  findSuiRegistryIndex,
  formatSuiAddress,
  normalizeSuiAddress,
  parseSuiAddress,
  parseSuiRootBcs,
  type SuiObjectMetadata,
} from '@zkpay/sdk/sui';

const DEFAULT_TTL_MS = 60_000;
const MAX_ROOT_COUNT = 1_024;

export interface SuiRegistryEntry {
  readonly id: string;
  readonly index: number | undefined;
}

interface CacheEntry {
  readonly entries: readonly SuiRegistryEntry[];
  readonly expiresAtMs: number;
}

function readBcsBytes(bcs: SuiObjectMetadata['bcs']): Uint8Array | null {
  if (bcs instanceof Uint8Array) return bcs;
  if (typeof bcs === 'string') return Buffer.from(bcs, 'base64');
  return null;
}

function normalizeMoveType(type: string): string {
  const separator = type.indexOf('::');
  if (separator === -1) return type;
  return `${normalizeSuiAddress(type.slice(0, separator))}${type.slice(separator)}`;
}

function fallbackEntries(deployment: SchemeDeployment): SuiRegistryEntry[] {
  const rootBytes =
    deployment.rootId === undefined ? undefined : parseSuiAddress(deployment.rootId);
  return activeAnchors(deployment).map((address) => {
    const id = normalizeSuiAddress(address);
    const index =
      rootBytes === undefined ? undefined : findSuiRegistryIndex(rootBytes, parseSuiAddress(id));
    return { id, index };
  });
}

export class SuiRegistryDirectory {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<readonly SuiRegistryEntry[]>>();

  constructor(
    private readonly logger: StructuredLogger,
    private readonly ttlMs: number = DEFAULT_TTL_MS,
  ) {}

  async list(
    caip2: string,
    deployment: SchemeDeployment,
    reader: SuiReader | undefined,
  ): Promise<readonly SuiRegistryEntry[]> {
    const fallback = fallbackEntries(deployment);
    const rootId = deployment.rootId;
    if (rootId === undefined || reader === undefined) return fallback;

    const cached = this.cache.get(caip2);
    if (cached !== undefined && Date.now() < cached.expiresAtMs) return cached.entries;

    const existing = this.inFlight.get(caip2);
    if (existing !== undefined) return existing;

    const pending = this.refresh(caip2, rootId, deployment.packageId, reader, cached?.entries ?? fallback)
      .finally(() => {
        if (this.inFlight.get(caip2) === pending) this.inFlight.delete(caip2);
      });
    this.inFlight.set(caip2, pending);
    return pending;
  }

  async pick(
    caip2: string,
    deployment: SchemeDeployment,
    reader: SuiReader | undefined,
    excluded: readonly string[],
  ): Promise<string> {
    const entries = await this.list(caip2, deployment, reader);
    const excludedSet = new Set(excluded);
    const available = entries.filter(
      (entry) =>
        !excludedSet.has(entry.id) &&
        !excludedSet.has(`${caip2}:${entry.id}`) &&
        (entry.index === undefined ||
          (!excludedSet.has(String(entry.index)) &&
            !excludedSet.has(`${caip2}:${String(entry.index)}`))),
    );
    if (available.length === 0) {
      throw new UnsupportedAnchorError(
        `No active Sui registries are open on ${caip2}`,
        'not-deployed',
      );
    }
    const chosen = available[randomInt(available.length)];
    if (chosen === undefined) {
      throw new UnsupportedAnchorError(
        `No active Sui registries are open on ${caip2}`,
        'not-deployed',
      );
    }
    return chosen.id;
  }

  private async refresh(
    caip2: string,
    rootId: string,
    packageId: string | undefined,
    reader: SuiReader,
    fallback: readonly SuiRegistryEntry[],
  ): Promise<readonly SuiRegistryEntry[]> {
    try {
      const normalizedRoot = normalizeSuiAddress(rootId);
      const object = await reader.getObject(normalizedRoot);
      if (object === null) throw new Error(`Root object ${normalizedRoot} not found`);
      const metadata = object.content as SuiObjectMetadata | undefined;
      if (metadata?.ownerType !== 'Shared') {
        throw new Error(`Root object ${normalizedRoot} is not shared`);
      }
      if (
        packageId !== undefined &&
        normalizeMoveType(object.type ?? '') !== `${normalizeSuiAddress(packageId)}::deposit::Root`
      ) {
        throw new Error(`Root object ${normalizedRoot} has unexpected type ${String(object.type)}`);
      }
      const raw = readBcsBytes(metadata.bcs);
      const parsed = raw === null ? null : parseSuiRootBcs(raw);
      if (
        parsed === null ||
        formatSuiAddress(parsed.id) !== normalizedRoot ||
        parsed.count < 1n ||
        parsed.count > BigInt(MAX_ROOT_COUNT)
      ) {
        throw new Error(`Root object ${normalizedRoot} has invalid BCS contents`);
      }
      const count = Number(parsed.count);
      const entries: SuiRegistryEntry[] = Array.from({ length: count }, (_, index) => ({
        id: deriveSuiRegistryId(normalizedRoot, BigInt(index)),
        index,
      }));
      this.cache.set(caip2, { entries, expiresAtMs: Date.now() + this.ttlMs });
      return entries;
    } catch (error) {
      this.logger.warn('sui_registry_directory_refresh_failed', {
        network: caip2,
        root_id: rootId,
        error,
      });
      return fallback;
    }
  }
}
