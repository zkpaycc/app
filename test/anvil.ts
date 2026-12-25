import {
  createTestClient,
  http,
  publicActions,
  walletActions,
  type PublicActions,
  type TestClient,
  type WalletActions,
} from 'viem';
import { } from 'vitest';
import { findProgram, runInBackground } from './child-process.js';
import { eventually } from './eventually.js';
import { findFreePort } from './free-port.js';

const STARTS_WITHIN_MS = 15_000;
const ANSWERS_WITHIN_MS = 60_000;

export interface Anvil {
  readonly url: string;
  readonly client: TestClient<'anvil'> & PublicActions & WalletActions;
}

export async function startAnvil(
  resources: AsyncDisposableStack,
  ...flags: readonly string[]
): Promise<Anvil> {
  const port = String(await findFreePort());
  await runInBackground(resources, findAnvil(), ['--port', port, ...flags]);
  const url = `http://127.0.0.1:${port}`;
  const client = createTestClient({
    mode: 'anvil',
    cacheTime: 0,
    pollingInterval: 100,
    // A transfer that is sent again would pay twice.
    transport: http(url, { retryCount: 0, timeout: ANSWERS_WITHIN_MS }),
  })
    .extend(publicActions)
    .extend(walletActions);
  await eventually(() => client.getChainId(), { timeout: STARTS_WITHIN_MS });
  return { url, client };
}

export function findAnvil(): string {
  return findProgram({ name: 'anvil', release: 'Foundry v1.11.0', folder: '.foundry/bin' });
}
