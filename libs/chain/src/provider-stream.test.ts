import { expect, it } from 'vitest';
import { RpcProviderPool, type ProviderEntry } from './provider-pool.js';

const CAPABILITIES = { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 };
const UNTAGGED = { name: 'untagged', url: 'https://a.example.com', capabilities: CAPABILITIES };
const GRPC = { ...UNTAGGED, name: 'grpc', transport: 'grpc' as const };

async function openedOn(providers: ProviderEntry[]): Promise<string[]> {
  const opened: string[] = [];
  const pool = new RpcProviderPool({ network: 'solana:devnet', providers });
  await pool.stream('grpc', new AbortController().signal, ({ name }) => {
    opened.push(name);
    return Promise.resolve();
  });
  return opened;
}

it('opens a stream only on a provider configured with its transport', async () => {
  expect(await openedOn([UNTAGGED, GRPC])).toEqual(['grpc']);
});

it('says so when no provider has the transport', async () => {
  await expect(openedOn([UNTAGGED])).rejects.toThrow('No grpc provider is configured');
});

it('starts behind the provider that ended the stream, not behind one that dropped', async () => {
  const opened: string[] = [];
  const pool = new RpcProviderPool({
    network: 'solana:devnet',
    providers: [GRPC, { ...GRPC, name: 'other' }],
  });
  const open = ({ name }: ProviderEntry): Promise<void> => {
    opened.push(name);
    return opened.length === 1 ? Promise.reject(new Error('dropped')) : Promise.resolve();
  };

  await pool.stream('grpc', new AbortController().signal, open);
  await pool.stream('grpc', new AbortController().signal, open);

  expect(opened).toEqual(['grpc', 'other', 'grpc']);
});

it('starts at the next provider after one ended the stream, but not after an abort', async () => {
  const opened: string[] = [];
  const pool = new RpcProviderPool({
    network: 'solana:devnet',
    providers: [GRPC, { ...GRPC, name: 'other' }],
  });
  const controller = new AbortController();
  const open = ({ name }: ProviderEntry): Promise<void> => {
    opened.push(name);
    if (opened.length === 2) controller.abort();
    return Promise.resolve();
  };

  await pool.stream('grpc', controller.signal, open);
  await pool.stream('grpc', controller.signal, open);
  await pool.stream('grpc', new AbortController().signal, open);
  await pool.stream('grpc', new AbortController().signal, open);

  expect(opened).toEqual(['grpc', 'other', 'other', 'grpc']);
});
