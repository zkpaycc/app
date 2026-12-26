import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Asset, Network, SchemeDeployment, Snapshot } from '@zkpay/registry';
import { openTemporaryFolder } from './temporary-folder.js';

export interface NetworkRecords {
  readonly network: Network;
  readonly deployment: SchemeDeployment;
  readonly coin: Asset;
}

export function withNetworks(registry: Snapshot, records: readonly NetworkRecords[]): Snapshot {
  return {
    ...registry,
    networks: [...registry.networks, ...records.map(({ network }) => network)],
    schemeDeployments: [
      ...registry.schemeDeployments,
      ...records.map(({ deployment }) => deployment),
    ],
    assets: [...registry.assets, ...records.map(({ coin }) => coin)],
  };
}

/** The same registry with no other network open. */
export function withOpenNetworks(registry: Snapshot, networks: readonly string[]): Snapshot {
  const schemeDeployments = registry.schemeDeployments.map((deployment) => ({
    ...deployment,
    status: networks.includes(deployment.caip2) ? 'active' : 'planned',
  }));
  return { ...registry, schemeDeployments };
}

/** The same registry with the contracts of one network in another status. */
export function withStatus(registry: Snapshot, network: string, status: string): Snapshot {
  const schemeDeployments = registry.schemeDeployments.map((deployment) =>
    deployment.caip2 === network ? { ...deployment, status } : deployment,
  );
  return { ...registry, schemeDeployments };
}

/** Gives the path for `REGISTRY_OVERRIDE_PATH`. */
export async function writeRegistry(
  resources: AsyncDisposableStack,
  registry: Snapshot,
): Promise<string> {
  const path = join(await openTemporaryFolder(resources), 'registry.json');
  await writeFile(path, JSON.stringify(registry));
  return path;
}
