import { YellowstoneClient, type RpcProviderPool } from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { FamilyAdapter } from './adapter.js';
import { SolanaFinality } from './solana-finality.js';
import { SolanaRecordReader } from './solana-records.js';
import { SolanaBlockRpc } from './solana-rpc.js';
import { SolanaScanner } from './solana-scanner.js';
import { SolanaStreamer } from './solana-streamer.js';

export interface SolanaAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly logger?: StructuredLogger;
}

/**
 * A payment is what a deposit or its associated token account gained in a transaction, and a sweep
 * is read from the instructions of our program.
 */
export function createSolanaAdapter(options: SolanaAdapterOptions): FamilyAdapter {
  const { network, pool, registry, logger } = options;
  const rpc = new SolanaBlockRpc(pool);
  const records = new SolanaRecordReader(network, logger ?? createLogger('monitor'));
  const programIds = listProgramIds(network, registry);
  const adapter = {
    family: 'solana',
    network,
    scanner: new SolanaScanner(rpc, records, programIds),
    finality: new SolanaFinality(rpc),
  };
  if (!pool.canStream('grpc')) return adapter;

  const yellowstone = new YellowstoneClient(pool);
  return {
    ...adapter,
    streamer: new SolanaStreamer(yellowstone, records, programIds),
    close: () => {
      yellowstone.close();
    },
  };
}

function listProgramIds(network: string, registry: RegistryClient): ReadonlySet<string> {
  return new Set(
    registry
      .getSnapshot()
      .schemeDeployments.filter(
        ({ caip2, scheme, anchor }) =>
          caip2 === network &&
          scheme.startsWith('solana/') &&
          anchor.length > 0 &&
          !anchor.startsWith('TBD-'),
      )
      .map(({ anchor }) => anchor),
  );
}
