import type { ProviderEntry } from '@app/chain';

export function providerAt(url: string, change: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    name: 'node',
    url,
    capabilities: { trace: false, archive: true, maxLogRange: 1_000, maxOrList: 100 },
    ...change,
  };
}
