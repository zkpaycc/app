import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getFamilySdkAdapters } from '@app/domain';
import { createAdapterSet, type AdapterSet } from '@zkpay/core';
import {
  SNAPSHOT_SHA256,
  createRegistryClient,
  type RegistryClient,
  type Snapshot,
} from '@zkpay/registry';

const BUNDLED_SNAPSHOT_PATH = createRequire(import.meta.url).resolve(
  '@zkpay/registry/snapshot.json',
);

export interface RegistryProviderOptions {
  /** A snapshot to read in place of the one that `@zkpay/registry` brings. */
  readonly overridePath?: string | undefined;
  readonly enabledNetworks?: readonly string[];
  readonly testnetOnly?: boolean;
}

export class RegistryProvider {
  readonly rawBytes: Buffer;
  readonly sha256: string;
  readonly client: RegistryClient;
  readonly adapterSet: AdapterSet = createAdapterSet(getFamilySdkAdapters());
  private readonly enabledNetworks: ReadonlySet<string>;

  constructor({
    overridePath,
    enabledNetworks = [],
    testnetOnly = false,
  }: RegistryProviderOptions = {}) {
    this.rawBytes = readFileSync(overridePath ?? BUNDLED_SNAPSHOT_PATH);
    this.sha256 = createHash('sha256').update(this.rawBytes).digest('hex');
    if (overridePath === undefined) assertBundledHash(this.sha256);
    this.client = createRegistryClient(JSON.parse(this.rawBytes.toString('utf8')) as Snapshot);
    for (const caip2 of enabledNetworks) assertUsable(this.client, caip2, testnetOnly);
    this.enabledNetworks = new Set(enabledNetworks);
  }

  isNetworkEnabled(caip2: string): boolean {
    return this.enabledNetworks.has(caip2);
  }
}

function assertBundledHash(sha256: string): void {
  if (sha256 === SNAPSHOT_SHA256) return;
  throw new Error(
    `The snapshot in @zkpay/registry has the SHA-256 ${sha256}, but was released with ${SNAPSHOT_SHA256}`,
  );
}

function assertUsable(registry: RegistryClient, caip2: string, testnetOnly: boolean): void {
  const network = registry.getNetwork(caip2);
  if (network === undefined) {
    throw new Error(`ENABLED_NETWORKS names ${caip2}, which the registry does not list`);
  }
  if (testnetOnly && !network.testnet) {
    throw new Error(`ENABLED_NETWORKS names the mainnet ${caip2}, but NETWORK_ENV is testnet`);
  }
}
