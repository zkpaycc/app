import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getFamilySdkAdapters } from '@app/domain';
import { createAdapterSet, type AdapterSet } from '@zkpay/core';
import {
  SNAPSHOT_SHA256,
  createRegistryClient,
  type Network,
  type RegistryClient,
  type Snapshot,
} from '@zkpay/registry';

const BUNDLED_SNAPSHOT_PATH = createRequire(import.meta.url).resolve(
  '@zkpay/registry/snapshot.json',
);

const SERVED_STATUSES = ['active', 'issuance-closed'];

export interface RegistryProviderOptions {
  /** A snapshot to read in place of the one that `@zkpay/registry` brings. */
  readonly overridePath?: string | undefined;
}

export class RegistryProvider {
  readonly rawBytes: Buffer;
  readonly sha256: string;
  readonly client: RegistryClient;
  readonly adapterSet: AdapterSet = createAdapterSet(getFamilySdkAdapters());

  constructor({ overridePath }: RegistryProviderOptions = {}) {
    this.rawBytes = readFileSync(overridePath ?? BUNDLED_SNAPSHOT_PATH);
    this.sha256 = createHash('sha256').update(this.rawBytes).digest('hex');
    if (overridePath === undefined) assertBundledHash(this.sha256);
    this.client = createRegistryClient(JSON.parse(this.rawBytes.toString('utf8')) as Snapshot);
  }
}

/** Those where payments are watched and forwarded. Only an `active` contract takes new ones. */
export function listServedNetworks(registry: RegistryClient): readonly Network[] {
  const served = SERVED_STATUSES.flatMap((status) => registry.listNetworks({ status }));
  return [...new Set(served)];
}

function assertBundledHash(sha256: string): void {
  if (sha256 === SNAPSHOT_SHA256) return;
  throw new Error(
    `The snapshot in @zkpay/registry has the SHA-256 ${sha256}, but was released with ${SNAPSHOT_SHA256}`,
  );
}
