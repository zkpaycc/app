import type { AnchorCheck, AnyFamilyAdapter, DecodedId } from '@zkpay/core';

/** Asks a chain once whether the contract of an id is ours. What it confirmed stays true. */
export class ContractChecks {
  private readonly checks = new Map<string, Promise<AnchorCheck>>();

  constructor(private readonly readers: ReadonlyMap<string, unknown>) {}

  check(id: DecodedId, adapter: AnyFamilyAdapter, network: string): Promise<AnchorCheck> {
    const { scheme, anchor } = id.fields;
    const key = `${network} ${String(scheme)} ${Buffer.from(anchor).toString('hex')}`;
    const asked = this.checks.get(key);
    if (asked !== undefined) return asked;

    const check = adapter.checkAnchor(id, { reader: this.readers.get(network) });
    this.checks.set(key, check);
    const forget = (): void => {
      this.checks.delete(key);
    };
    check.then(({ status }) => {
      if (status !== 'verified') forget();
    }, forget);
    return check;
  }
}
