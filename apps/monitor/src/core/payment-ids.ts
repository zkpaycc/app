import { ContractChecks, findListedAsset, type RegistryProvider } from '@app/chain';
import { paymentColumnsOf, type PaymentEntity } from '@app/db';
import { MAX_RFC3339_EPOCH_SECONDS } from '@app/domain';
import {
  decodeId,
  digest as digestOf,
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
  private readonly contracts: ContractChecks;

  constructor(
    private readonly registry: RegistryProvider,
    private readonly readers: ReadonlyMap<string, unknown>,
  ) {
    this.contracts = new ContractChecks(readers);
  }

  parse(text: string): ParsedId {
    const id = decodeId(text);
    const { fields, terms, payable } = id;
    const { client, adapterSet } = this.registry;
    const adapter = adapterSet.getByCode(fields.family);
    const network = adapter && client.getNetworkByRef(adapter.family, fields.networkRef);
    if (adapter === undefined || network === undefined) {
      throw new Error('the registry does not list its network');
    }
    if (!this.readers.has(network.caip2)) {
      throw new Error(`no provider is configured for ${network.caip2}`);
    }
    if (!payable) throw new Error('it has a term that this version does not know');
    if (terms.quoteExpiry !== undefined && terms.quoteExpiry > MAX_RFC3339_EPOCH_SECONDS) {
      throw new Error('its quote expires after the year 9999');
    }
    const asset = findListedAsset(id, network, client);
    if (asset === undefined) throw new Error('the registry does not list the asset it asks for');
    return { id, digest: Buffer.from(digestOf(id.payload)), network, asset, adapter };
  }

  async toPayment(parsed: ParsedId): Promise<Partial<PaymentEntity>> {
    const { id, asset, adapter } = parsed;
    const deposit = await adapter.deriveDeposit(id, await this.verifyAnchor(parsed));
    return { ...paymentColumnsOf({ ...parsed, deposit }), sweepThreshold: asset.sweepThreshold };
  }

  private async verifyAnchor({ id, adapter, network }: ParsedId): Promise<VerifiedAnchor> {
    const check = await this.contracts.check(id, adapter, network.caip2);
    if (check.status === 'verified') return check.anchor;
    if (check.status === 'unsupported') {
      throw new Error(`its contract is unsupported (${check.reason})`);
    }
    const reason = check.cause instanceof Error ? check.cause.message : check.reason;
    throw new Error(`its contract could not be read: ${reason}`);
  }
}
