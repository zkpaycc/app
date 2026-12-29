import { FAMILY_SPECS } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import type { AddressFeed } from './adapter.js';

const PAGE_SIZE = 50_000;

export interface WatchedPayment {
  readonly digest: Buffer;
  readonly network: string;
  readonly asset: string;
  readonly address: string;
  readonly addressBytes: Buffer;
}

export interface PaymentLookup extends AddressFeed {
  byAddress(addresses: Iterable<string>): Promise<ReadonlyMap<string, WatchedPayment>>;
}

export interface WatchedPaymentsOptions {
  readonly family: string;
  readonly network: string;
  readonly dataSource: DataSource;
  readonly registry: RegistryClient;
  readonly pageSize?: number;
}

interface PaymentRow {
  readonly digest: Buffer;
  readonly network: string;
  readonly asset: string;
  readonly watch_address: string;
  readonly deposit_bytes: Buffer;
}

export class WatchedPayments implements PaymentLookup {
  private readonly networks: readonly string[];

  constructor(private readonly options: WatchedPaymentsOptions) {
    this.networks = listNetworksPayableOn(options);
  }

  async byAddress(addresses: Iterable<string>): Promise<ReadonlyMap<string, WatchedPayment>> {
    const wanted = [...new Set(addresses)];
    if (wanted.length === 0) return new Map();
    const rows: PaymentRow[] = await this.options.dataSource.query(
      `SELECT digest, network, asset, watch_address, deposit_bytes FROM payments
       WHERE family = $1 AND network = ANY($2::text[]) AND watch_address = ANY($3::text[])`,
      [this.options.family, this.networks, wanted],
    );
    return new Map(
      rows.map((row) => [
        row.watch_address,
        {
          digest: row.digest,
          network: row.network,
          asset: row.asset,
          address: row.watch_address,
          addressBytes: row.deposit_bytes,
        },
      ]),
    );
  }

  async *addressPages(createdSince: Date): AsyncGenerator<readonly string[]> {
    for (const network of this.networks) yield* this.addressPagesOf(network, createdSince);
  }

  private async *addressPagesOf(
    network: string,
    createdSince: Date,
  ): AsyncGenerator<readonly string[]> {
    const { dataSource, family, pageSize = PAGE_SIZE } = this.options;
    let after: string | undefined = '';
    while (after !== undefined) {
      const rows: Pick<PaymentRow, 'watch_address'>[] = await dataSource.query(
        `SELECT watch_address FROM payments
         WHERE family = $1 AND network = $2 AND created_at >= $3 AND watch_address > $4
         ORDER BY watch_address LIMIT $5`,
        [family, network, createdSince, after, pageSize],
      );
      yield rows.map((row) => row.watch_address);
      after = rows.length < pageSize ? undefined : rows.at(-1)?.watch_address;
    }
  }
}

function listNetworksPayableOn({ family, network, registry }: WatchedPaymentsOptions): string[] {
  const isShared = FAMILY_SPECS.get(family)?.capabilities.sharedWatchSetAcrossNetworks === true;
  if (!isShared) return [network];
  const isTestnet = registry.getNetwork(network)?.testnet;
  return registry
    .listNetworks({ family })
    .filter(({ testnet }) => testnet === isTestnet)
    .map(({ caip2 }) => caip2);
}
