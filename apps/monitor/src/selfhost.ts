import { readFileSync } from 'node:fs';
import type { RegistryProvider } from '@app/chain';
import {
  canonicalWatchAddressForFamily,
  extractRawTermsBytes,
} from '@app/domain';
import {
  decodeId,
  digest as computeDigest,
  familyNameByCode,
  paymentRef,
  toCaip10,
  toCaip19,
} from '@zkpay/core';
import type { DataSource } from 'typeorm';

export interface SeedWatchIdsResult {
  readonly loaded: number;
  readonly inserted: number;
  readonly skipped: number;
}

export function parseWatchIdsText(content: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}

export async function seedWatchIdsFromFile(params: {
  readonly filePath: string;
  readonly dataSource: DataSource;
  readonly registry: RegistryProvider;
  readonly readers?: ReadonlyMap<string, unknown>;
}): Promise<SeedWatchIdsResult> {
  const content = readFileSync(params.filePath, 'utf8');
  const ids = parseWatchIdsText(content);
  let inserted = 0;
  let skipped = 0;

  const suiRefMap = params.registry.client.getSuiNetworkRefMap();
  const snapshot = params.registry.client.getSnapshot();

  for (const idText of ids) {
    const decoded = decodeId(idText);
    const { fields } = decoded;
    const adapter = params.registry.adapterSet.getByCode(fields.family);
    const family = adapter?.family ?? familyNameByCode(fields.family);
    if (adapter === undefined || family === undefined) {
      throw new Error(`WATCH_IDS_PATH: unsupported family code ${String(fields.family)}`);
    }

    const regNetwork = params.registry.client.getNetworkByRef(family, fields.networkRef);
    if (regNetwork === undefined) {
      throw new Error(`WATCH_IDS_PATH: unknown network ref for family "${family}"`);
    }

    const reader = params.readers?.get(regNetwork.caip2);
    const anchorCheck = await adapter.checkAnchor(
      decoded,
      reader !== undefined ? { reader } : undefined,
    );
    if (anchorCheck.status !== 'verified') {
      throw new Error(
        `WATCH_IDS_PATH: anchor check failed for ${regNetwork.caip2} (${anchorCheck.status}: ${anchorCheck.reason})`,
      );
    }

    const deposit = await adapter.deriveDeposit(decoded, anchorCheck.anchor);
    const caip19 =
      toCaip19(family, fields.networkRef, decoded.terms.asset, suiRefMap) ??
      (decoded.terms.asset === undefined
        ? snapshot.assets.find(
            (a) =>
              a.network === regNetwork.caip2 &&
              (a.standard === 'native' || a.contract === null),
          )?.id
        : undefined);
    if (caip19 === undefined) {
      throw new Error(`WATCH_IDS_PATH: unable to resolve CAIP-19 asset on ${regNetwork.caip2}`);
    }

    const regAsset = params.registry.client.getAsset(caip19);
    const sweepThreshold =
      regAsset !== undefined && /^[0-9]+$/.test(regAsset.sweepThreshold)
        ? regAsset.sweepThreshold
        : '0';

    const destDisplay = adapter.formatAddress(fields.destination, fields.networkRef);
    const destCaip10 =
      toCaip10(family, fields.networkRef, destDisplay, suiRefMap) ??
      `${regNetwork.caip2}:${destDisplay}`;
    const digestBytes = Buffer.from(computeDigest(decoded.payload));
    const ref = paymentRef(digestBytes).replace(/-/g, '');
    const watchAddress = canonicalWatchAddressForFamily(family, deposit.address);
    const rawTerms = Buffer.from(extractRawTermsBytes(decoded.payload));
    const hasAmount = decoded.terms.amount !== undefined;
    const quoteExpiry =
      decoded.terms.quoteExpiry !== undefined
        ? new Date(Number(decoded.terms.quoteExpiry) * 1000)
        : null;

    const rows: Array<{ digest: Buffer }> = await params.dataSource.query(
      `
      INSERT INTO payments (
        digest, id_bytes, format, family, scheme, network_ref, network,
        anchor, destination, destination_caip10, nonce, terms,
        asset, amount, quote_expiry, deposit_bytes, deposit_address, watch_address,
        ref, kind, livemode, merchant_id, registered_via, registrant_ip_hash,
        tolerance_bps, sweep_threshold, metadata
      )
      VALUES (
        $1, $2, 2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13, $14, $15, $16, $17,
        $18, $19, $20, NULL, 'selfhost', NULL,
        0, $21, '{}'::jsonb
      )
      ON CONFLICT (digest) DO NOTHING
      RETURNING digest
      `,
      [
        digestBytes,
        Buffer.from(decoded.payload),
        family,
        fields.scheme,
        Buffer.from(fields.networkRef),
        regNetwork.caip2,
        Buffer.from(fields.anchor),
        Buffer.from(fields.destination),
        destCaip10,
        Buffer.from(fields.nonce),
        rawTerms,
        caip19,
        decoded.terms.amount !== undefined ? decoded.terms.amount.toString(10) : null,
        quoteExpiry,
        Buffer.from(deposit.raw),
        deposit.address,
        watchAddress,
        ref,
        hasAmount ? 'single' : 'reusable',
        !regNetwork.testnet,
        sweepThreshold,
      ],
    );

    if (rows.length > 0) {
      inserted += 1;
    } else {
      skipped += 1;
    }
  }

  return { loaded: ids.length, inserted, skipped };
}
