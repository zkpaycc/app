import { YellowstoneClient } from '@app/chain';
import { isDeployed, type RegistryClient } from '@zkpay/registry';
import type { BlockAdapter, BlockAdapterOptions } from '../../core/adapter.js';
import { isCanonicalSolanaAccount } from './solana-account.js';
import { SolanaFinality } from './solana-finality.js';
import { SolanaRecordReader } from './solana-records.js';
import { SolanaBlockRpc } from './solana-rpc.js';
import { SolanaScanner } from './solana-scanner.js';
import { SolanaStreamer } from './solana-streamer.js';

/**
 * Pure generic Solana block adapter.
 * Transfers are observed from balance deltas; contract settlements are read from program instructions.
 */
export function createSolanaAdapter({
  network,
  pool,
  registry,
  confirmations,
}: BlockAdapterOptions): BlockAdapter {
  const rpc = new SolanaBlockRpc(pool);
  const records = new SolanaRecordReader(network);
  const programIds = listProgramIds(network, registry);
  const adapter: BlockAdapter = {
    family: 'solana',
    network,
    scanner: new SolanaScanner(rpc, records, programIds),
    finality: new SolanaFinality(network, rpc, registry, confirmations),
    isCanonicalReceivingAccount(transfer) {
      if (transfer.accountRef === undefined) return true;
      return isCanonicalSolanaAccount({
        deposit: transfer.to,
        account: transfer.accountRef.account,
        token: {
          mint: transfer.accountRef.assetRef,
          program: transfer.accountRef.qualifier,
        },
      });
    },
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
        (deployment) =>
          deployment.caip2 === network &&
          deployment.scheme.startsWith('solana/') &&
          isDeployed(deployment),
      )
      .map(({ anchor }) => anchor),
  );
}
