import type { RegistryClient } from '@zkpay/registry';

export class EvmNetwork {
  readonly nativeAsset: string;
  private readonly nativeLogsFrom: bigint | undefined;

  constructor(
    readonly id: string,
    registry: RegistryClient,
  ) {
    const native = registry
      .getSnapshot()
      .assets.find(({ network, standard }) => network === id && standard === 'native');
    if (native === undefined) throw new Error(`The registry has no native asset for ${id}`);
    this.nativeAsset = native.id;
    const capabilities: Readonly<Record<string, unknown>> =
      registry.getNetwork(id)?.capabilities ?? {};
    const height = capabilities['eip7708Logs'];
    if (typeof height === 'number') this.nativeLogsFrom = BigInt(height);
  }

  /** Whether every transfer of native coin shows as a log, as EIP-7708 has it. */
  hasNativeLogs(height: bigint): boolean {
    return this.nativeLogsFrom !== undefined && height >= this.nativeLogsFrom;
  }

  tokenAsset(contract: string): string {
    return `${this.id}/erc20:${contract}`;
  }
}
