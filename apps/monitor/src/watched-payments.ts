import { getFamilySpec } from '@app/domain';
import type { DataSource } from 'typeorm';
import type { PaymentLookup, WatchedPayment } from './families/adapter.js';

const PAGE_SIZE = 50_000;

interface PaymentRow {
  readonly digest: Buffer;
  readonly network: string;
  readonly asset: string;
  readonly watch_address: string;
  readonly deposit_bytes: Buffer;
}

/** The payments a network's blocks are searched for, read from the `payments` table. */
export class WatchedPayments implements PaymentLookup {
  /** `null` where one deposit address exists on every network of the family. */
  private readonly network: string | null;

  constructor(
    private readonly dataSource: DataSource,
    private readonly family: string,
    network: string,
    private readonly pageSize = PAGE_SIZE,
  ) {
    const isShared = getFamilySpec(family)?.capabilities.sharedWatchSetAcrossNetworks === true;
    this.network = isShared ? null : network;
  }

  async byAddress(addresses: Iterable<string>): Promise<ReadonlyMap<string, WatchedPayment>> {
    const payments = await this.find('watch_address = ANY($3::text[])', [...new Set(addresses)]);
    return new Map(payments.map((payment) => [payment.address, payment]));
  }

  async byDigest(digests: Iterable<string>): Promise<ReadonlyMap<string, WatchedPayment>> {
    const payments = await this.find(
      'digest = ANY($3::bytea[])',
      [...new Set(digests)].map((digest) => Buffer.from(digest, 'hex')),
    );
    return new Map(payments.map((payment) => [payment.digest.toString('hex'), payment]));
  }

  async *addressPages(createdSince: Date): AsyncGenerator<readonly string[]> {
    let after: string | undefined = '';
    while (after !== undefined) {
      const rows: Pick<PaymentRow, 'watch_address'>[] = await this.dataSource.query(
        `SELECT watch_address FROM payments
         WHERE family = $1 AND ($2::text IS NULL OR network = $2)
           AND created_at >= $3 AND watch_address > $4
         ORDER BY watch_address LIMIT $5`,
        [this.family, this.network, createdSince, after, this.pageSize],
      );
      yield rows.map((row) => row.watch_address);
      after = rows.length < this.pageSize ? undefined : rows.at(-1)?.watch_address;
    }
  }

  private async find(condition: string, keys: readonly unknown[]): Promise<WatchedPayment[]> {
    if (keys.length === 0) return [];
    const rows: PaymentRow[] = await this.dataSource.query(
      `SELECT digest, network, asset, watch_address, deposit_bytes FROM payments
       WHERE family = $1 AND ($2::text IS NULL OR network = $2) AND ${condition}`,
      [this.family, this.network, keys],
    );
    return rows.map((row) => ({
      digest: row.digest,
      network: row.network,
      asset: row.asset,
      address: row.watch_address,
      addressBytes: row.deposit_bytes,
    }));
  }
}
