import type { RegistryProvider } from '@app/chain';
import { idColumnsOf, type PaymentEntity } from '@app/db';
import {
  FAMILY_SPECS,
  MAX_RFC3339_EPOCH_SECONDS,
  canonicalWatchAddressForFamily,
} from '@app/domain';
import {
  decodeId,
  digest as digestOf,
  toCaip19,
  type AnyFamilyAdapter,
  type DecodedId,
  type VerifiedAnchor,
} from '@zkpay/core';
import type { Asset, Network } from '@zkpay/registry';

export interface ParsedId {
  readonly id: DecodedId;
  readonly digest: Buffer;
  readonly network: Network;
  readonly asset: Asset;
  readonly adapter: AnyFamilyAdapter;
}

export class PaymentIds {
  private readonly anchors = new Map<string, Promise<VerifiedAnchor>>();

  constructor(
    private readonly registry: RegistryProvider,
    /** One for every network that is enabled. */
    private readonly readers: ReadonlyMap<string, unknown>,
  ) {}

  parse(text: string): ParsedId {
    const id = decodeId(text);
    const { familyName = '', fields, terms, payable } = id;
    const network = this.registry.client.getNetworkByRef(familyName, fields.networkRef);
    const adapter = this.registry.adapterSet.getByFamily(familyName);
    if (network === undefined || adapter === undefined) {
      throw new Error('the registry does not list its network');
    }
    if (!this.readers.has(network.caip2)) {
      throw new Error(`${network.caip2} is not in ENABLED_NETWORKS`);
    }
    if (!payable) throw new Error('it has a term that this version does not know');
    if (terms.quoteExpiry !== undefined && terms.quoteExpiry > MAX_RFC3339_EPOCH_SECONDS) {
      throw new Error('its quote expires after the year 9999');
    }
    const digest = Buffer.from(digestOf(id.payload));
    return { id, digest, network, asset: this.findAsset(id, network), adapter };
  }

  /** Asks the chain about every contract once. */
  async toPayment(parsed: ParsedId): Promise<Partial<PaymentEntity>> {
    const { id, network, asset, adapter } = parsed;
    const { fields, terms } = id;
    const deposit = await adapter.deriveDeposit(id, await this.verifyAnchor(parsed));
    const destination = adapter.formatAddress(fields.destination, fields.networkRef);
    return {
      ...idColumnsOf(id),
      family: network.family,
      network: network.caip2,
      destinationCaip10: `${network.caip2}:${destination}`,
      asset: asset.id,
      quoteExpiry:
        terms.quoteExpiry === undefined ? null : new Date(Number(terms.quoteExpiry) * 1_000),
      depositBytes: Buffer.from(deposit.raw),
      depositAddress: deposit.address,
      watchAddress: canonicalWatchAddressForFamily(network.family, deposit.address),
      kind: terms.amount === undefined ? 'reusable' : 'single',
      livemode: !network.testnet,
      sweepThreshold: asset.sweepThreshold,
    };
  }

  private findAsset({ fields, terms }: DecodedId, { family }: Network): Asset {
    const { client } = this.registry;
    const caip19 = toCaip19(family, fields.networkRef, terms.asset, client.getSuiNetworkRefMap());
    const asset = caip19 === undefined ? undefined : client.getAsset(caip19);
    const isListed =
      asset !== undefined &&
      (terms.asset === undefined ||
        FAMILY_SPECS.get(family)?.matchesRegistryAsset?.(terms.asset, asset) !== false);
    if (!isListed) throw new Error('the registry does not list the asset it asks for');
    return asset;
  }

  private verifyAnchor(parsed: ParsedId): Promise<VerifiedAnchor> {
    const { scheme, anchor } = parsed.id.fields;
    const key = [parsed.network.caip2, scheme, Buffer.from(anchor).toString('hex')].join(' ');
    let verified = this.anchors.get(key);
    if (verified === undefined) {
      verified = this.askForAnchor(parsed);
      this.anchors.set(key, verified);
    }
    return verified;
  }

  private async askForAnchor({ id, network, adapter }: ParsedId): Promise<VerifiedAnchor> {
    const reader = this.readers.get(network.caip2);
    const check = await adapter.checkAnchor(id, { reader });
    if (check.status === 'verified') return check.anchor;
    throw new Error(`its contract is ${check.status} (${check.reason})`);
  }
}
