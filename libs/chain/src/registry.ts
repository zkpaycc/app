import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getFamilySdkAdapters } from '@app/domain';
import { createAdapterSet, type AdapterSet, type AnyFamilyAdapter } from '@zkpay/core';
import {
  SNAPSHOT_SHA256,
  createRegistryClient,
  type RegistryClient,
  type Snapshot,
} from '@zkpay/registry';

export interface RegistryProviderOptions {
  readonly overridePath?: string;
  readonly nodeEnv?: string;
  readonly enabledNetworks?: readonly string[];
  readonly testnetOnly?: boolean;
  /** Optional explicit or extended `@zkpay/core` adapters (defaults to all registered `BackendFamilySpec` adapters). */
  readonly adapters?: readonly AnyFamilyAdapter[];
}

export class RegistryProvider {
  readonly rawBytes: Buffer;
  readonly sha256: string;
  readonly client: RegistryClient;
  readonly adapterSet: AdapterSet;
  readonly enabledNetworks: ReadonlySet<string>;
  readonly isOverride: boolean;

  constructor(options: RegistryProviderOptions = {}) {
    const nodeEnv = options.nodeEnv ?? process.env['NODE_ENV'] ?? 'development';
    const overridePath = options.overridePath;

    if (overridePath !== undefined && nodeEnv === 'production') {
      throw new Error('REGISTRY_OVERRIDE_PATH is forbidden when NODE_ENV=production');
    }

    if (overridePath !== undefined) {
      this.rawBytes = readFileSync(overridePath);
      this.isOverride = true;
    } else {
      const require = createRequire(import.meta.url);
      const snapshotPath = require.resolve('@zkpay/registry/snapshot.json');
      this.rawBytes = readFileSync(snapshotPath);
      this.isOverride = false;
    }

    this.sha256 = createHash('sha256').update(this.rawBytes).digest('hex');

    if (!this.isOverride && this.sha256 !== SNAPSHOT_SHA256) {
      throw new Error(
        `Bundled @zkpay/registry snapshot SHA-256 mismatch: expected ${SNAPSHOT_SHA256}, actual ${this.sha256}`,
      );
    }

    const parsed = JSON.parse(this.rawBytes.toString('utf8')) as Snapshot;
    this.client = createRegistryClient(parsed);
    this.adapterSet = createAdapterSet(options.adapters ?? getFamilySdkAdapters());

    const enabled = new Set<string>();
    for (const caip2 of options.enabledNetworks ?? []) {
      const network = this.client.getNetwork(caip2);
      if (network === undefined) {
        throw new Error(`ENABLED_NETWORKS contains unknown network "${caip2}" not in registry`);
      }
      if (options.testnetOnly === true && !network.testnet) {
        throw new Error(
          `ENABLED_NETWORKS contains mainnet network "${caip2}" while testnet-only mode (NETWORK_ENV=testnet) is enforced`,
        );
      }
      enabled.add(caip2);
    }
    this.enabledNetworks = enabled;
  }

  isNetworkEnabled(caip2: string): boolean {
    return this.enabledNetworks.has(caip2);
  }
}
