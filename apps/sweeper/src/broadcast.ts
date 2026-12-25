import { NodeRefusedError, type ProviderEntry } from '@app/chain';

const TIMEOUT_MS = 10_000;

export type BroadcastResult<T = unknown> =
  | { readonly reception: 'accepted'; readonly answer: T }
  | { readonly reception: 'refused' | 'unclear'; readonly reason: string };

export async function broadcast<T>(
  providers: readonly ProviderEntry[],
  send: (provider: ProviderEntry, signal: AbortSignal) => Promise<T>,
): Promise<BroadcastResult<T>> {
  const offers = providers.map((provider) => send(provider, AbortSignal.timeout(TIMEOUT_MS)));
  try {
    return { reception: 'accepted', answer: await Promise.any(offers) };
  } catch (error) {
    const errors = (error as AggregateError).errors as readonly unknown[];
    // One refusal is enough, or a dead provider would keep the transaction under way for ever. If that
    // provider has it after all, the next one only costs gas.
    const isRefused = errors.some((each) => each instanceof NodeRefusedError);
    return {
      reception: isRefused ? 'refused' : 'unclear',
      reason: errors
        .map((each, index) => `${providers[index]?.name ?? ''}: ${messageOf(each)}`)
        .join('; '),
    };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
