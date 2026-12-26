import {
  createRegistryClient,
  type Asset,
  type Network,
  type RegistryClient,
  type SchemeDeployment,
  type Snapshot,
} from '@zkpay/registry';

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

export function withPlannedDeployments(registry: RegistryClient): RegistryClient {
  const snapshot = registry.getSnapshot();
  const schemeDeployments = snapshot.schemeDeployments.map((deployment) => ({
    ...deployment,
    status: 'planned',
  }));
  return createRegistryClient({ ...snapshot, schemeDeployments });
}
