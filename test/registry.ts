import { createRegistryClient, type RegistryClient } from '@zkpay/registry';

export function withPlannedDeployments(registry: RegistryClient): RegistryClient {
  const snapshot = registry.getSnapshot();
  const schemeDeployments = snapshot.schemeDeployments.map((deployment) => ({
    ...deployment,
    status: 'planned',
  }));
  return createRegistryClient({ ...snapshot, schemeDeployments });
}
