import type { ProviderEntry } from '@app/chain';

export function providerAt(url: string, change: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    name: 'node',
    url,
    capabilities: { trace: false },
    ...change,
  };
}

export function rpcConfigOf(networks: Readonly<Record<string, readonly ProviderEntry[]>>): string {
  return JSON.stringify({ networks });
}
