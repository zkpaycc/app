import type { RpcProviderPool } from '@app/chain';
import { normalizeSuiAddress, parseSuiAddress } from '@zkpay/family-sui';
import type { RegistryClient } from '@zkpay/registry';
import {
  buildSuiBalanceSource,
  buildSuiEventSource,
  type BlockHeader,
  type BlockRef,
  type CandidateTransfer,
  type FamilyAdapter,
  type SweepFact,
  type WatchSet,
} from './adapter.js';

const SUI_NATIVE_COIN_TYPE = '0x2::sui::SUI';

interface SuiCheckpointResponse {
  readonly sequenceNumber?: string;
  readonly digest?: string;
  readonly previousDigest?: string | null;
  readonly timestampMs?: string;
  readonly transactions?: readonly string[];
}

interface SuiBalanceChange {
  readonly owner?: { readonly AddressOwner?: string } | string;
  readonly coinType?: string;
  readonly amount?: string;
}

interface SuiEventEntry {
  readonly type?: string;
  readonly parsedJson?: Record<string, unknown>;
}

interface SuiTxBlockResponse {
  readonly digest?: string;
  readonly checkpoint?: string;
  readonly timestampMs?: string;
  readonly transaction?: { readonly data?: { readonly sender?: string } };
  readonly effects?: { readonly status?: { readonly status?: string } };
  readonly balanceChanges?: readonly SuiBalanceChange[];
  readonly events?: readonly SuiEventEntry[];
}

function encodeSuiCoinCaip19(network: string, coinType: string): string {
  if (
    coinType === SUI_NATIVE_COIN_TYPE ||
    coinType.endsWith('::sui::SUI')
  ) {
    return `${network}/slip44:784`;
  }
  return `${network}/coin:${coinType.replace(/::/g, '%3A%3A')}`;
}

export interface SuiMonitorAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
}

/**
 * Sui checkpoint block-follower monitor adapter (`MON-09`, `SWP-05`, `D-91`):
 * - Follows certified checkpoints (final upon certification; previous-digest link verified).
 * - Credits positive `balanceChanges` (covers both Coin objects & SIP-58 address balances)
 *   keyed `bal:<address>:<coinType>` when `effects.status.status === 'success'`.
 * - Decodes immutable `sui/1` `Swept` Move events for the settlement ledger (`SWP-05`).
 */
export class SuiMonitorAdapter implements FamilyAdapter {
  readonly family = 'sui';
  readonly network: string;
  readonly mode = 'block_follower' as const;

  private readonly pool: RpcProviderPool;
  private readonly packageIdLower: string | null;

  constructor(options: SuiMonitorAdapterOptions) {
    this.network = options.network;
    this.pool = options.pool;
    const dep = options.registry.getSchemeDeployment(options.network, 'sui/1');
    this.packageIdLower =
      dep !== undefined && dep.anchor.startsWith('0x')
        ? normalizeSuiAddress(dep.anchor).toLowerCase()
        : null;
  }

  async tip(): Promise<BlockRef> {
    const { value: seqStr } = await this.pool.jsonRpc<string>(
      'sui_getLatestCheckpointSequenceNumber',
      [],
      { methodClass: 'head' },
    );
    const seq = BigInt(seqStr);
    const hdr = await this.block(seq);
    return hdr !== null ? { number: hdr.number, hash: hdr.hash } : { number: seq, hash: seqStr };
  }

  async finalHead(): Promise<BlockRef> {
    // Sui checkpoints are final once certified (`monitor.md`)
    return this.tip();
  }

  async block(ref: bigint | BlockRef): Promise<BlockHeader | null> {
    const seq = typeof ref === 'bigint' ? ref : ref.number;
    const { value: cp } = await this.pool.jsonRpc<SuiCheckpointResponse | null>(
      'sui_getCheckpoint',
      [seq.toString(10)],
      { methodClass: 'block' },
    );
    if (cp === null || cp.sequenceNumber === undefined || cp.digest === undefined) {
      return null;
    }
    return {
      number: BigInt(cp.sequenceNumber),
      hash: cp.digest,
      parentHash: cp.previousDigest ?? '',
      time: new Date(Number(cp.timestampMs ?? Date.now())),
    };
  }

  private async fetchCheckpointTxs(header: BlockHeader): Promise<SuiTxBlockResponse[]> {
    const { value: cp } = await this.pool.jsonRpc<SuiCheckpointResponse | null>(
      'sui_getCheckpoint',
      [header.number.toString(10)],
      { methodClass: 'block' },
    );
    const digests = cp?.transactions ?? [];
    if (digests.length === 0) return [];

    const { value: txs } = await this.pool.jsonRpc<SuiTxBlockResponse[]>(
      'sui_multiGetTransactionBlocks',
      [
        digests,
        {
          showInput: true,
          showEffects: true,
          showEvents: true,
          showBalanceChanges: true,
        },
      ],
      { methodClass: 'block' },
    );
    return txs;
  }

  async scan(header: BlockHeader, watch: WatchSet): Promise<CandidateTransfer[]> {
    const txs = await this.fetchCheckpointTxs(header);
    const out: CandidateTransfer[] = [];

    for (const tx of txs) {
      if (tx.digest === undefined || tx.effects?.status?.status !== 'success') continue;
      const sender = tx.transaction?.data?.sender;
      const isSweep = (tx.events ?? []).some(
        (e) =>
          this.packageIdLower !== null &&
          typeof e.type === 'string' &&
          e.type.toLowerCase().startsWith(`${this.packageIdLower}::deposit::swept`),
      );

      for (const bc of tx.balanceChanges ?? []) {
        const ownerAddr =
          typeof bc.owner === 'object' ? bc.owner.AddressOwner : undefined;
        if (ownerAddr === undefined || bc.coinType === undefined || bc.amount === undefined) {
          continue;
        }
        const delta = BigInt(bc.amount);
        if (delta <= 0n) continue;

        const normAddr = normalizeSuiAddress(ownerAddr);
        const watched = watch.lookup(normAddr);
        if (watched === undefined) continue;

        out.push({
          network: this.network,
          txHash: tx.digest,
          source: buildSuiBalanceSource(normAddr, bc.coinType),
          blockNumber: header.number,
          blockHash: header.hash,
          blockTime: header.time,
          deposit: normAddr,
          depositBytes: parseSuiAddress(normAddr),
          ...(sender !== undefined ? { from: `${this.network}:${normalizeSuiAddress(sender)}` } : {}),
          asset: encodeSuiCoinCaip19(this.network, bc.coinType),
          amount: delta,
          succeeded: true,
          internal: isSweep,
          method: 'bal',
        });
      }
    }

    return out;
  }

  async sweepFacts(header: BlockHeader, watch: WatchSet): Promise<SweepFact[]> {
    if (this.packageIdLower === null) return [];
    const txs = await this.fetchCheckpointTxs(header);
    const out: SweepFact[] = [];

    for (const tx of txs) {
      if (tx.digest === undefined || tx.effects?.status?.status !== 'success') continue;
      const sender = tx.transaction?.data?.sender;
      const events = tx.events ?? [];

      for (let i = 0; i < events.length; i += 1) {
        const ev = events[i];
        if (
          ev?.type === undefined ||
          !ev.type.toLowerCase().startsWith(`${this.packageIdLower}::deposit::swept`) ||
          ev.parsedJson === undefined
        ) {
          continue;
        }
        const json = ev.parsedJson;
        const depositRaw = typeof json['deposit'] === 'string' ? json['deposit'] : null;
        if (depositRaw === null) continue;
        const normDeposit = normalizeSuiAddress(depositRaw);
        const watched = watch.lookup(normDeposit);
        if (watched === undefined) continue;

        const coinType =
          typeof json['coin_type'] === 'string' ? json['coin_type'] : SUI_NATIVE_COIN_TYPE;
        const rawMerch = json['merchant_amount'];
        const rawFee = json['fee_amount'];
        const merchantAmount = BigInt(
          typeof rawMerch === 'string' || typeof rawMerch === 'number' ? rawMerch : 0,
        );
        const feeAmount = BigInt(
          typeof rawFee === 'string' || typeof rawFee === 'number' ? rawFee : 0,
        );

        out.push({
          network: this.network,
          txHash: tx.digest,
          source: buildSuiEventSource(i),
          blockNumber: header.number,
          blockHash: header.hash,
          blockTime: header.time,
          deposit: normDeposit,
          depositBytes: parseSuiAddress(normDeposit),
          asset: encodeSuiCoinCaip19(this.network, coinType),
          kind: 'swept',
          merchantAmount,
          feeAmount,
          feeTo: feeAmount > 0n ? 'treasury' : 'destination',
          ...(sender !== undefined ? { sweptBy: normalizeSuiAddress(sender) } : {}),
        });
      }
    }

    return out;
  }
}
