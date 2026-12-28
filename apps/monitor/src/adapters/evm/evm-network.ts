import { findNativeCoin } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/evm';

export class EvmNetwork {
  readonly nativeAsset: string;
  readonly factory: string;
  private readonly nativeLogsFrom: bigint | undefined;

  constructor(
    readonly id: string,
    registry: RegistryClient,
  ) {
    const native = findNativeCoin(id, registry);
    if (native === undefined) throw new Error(`The registry has no native asset for ${id}`);
    this.nativeAsset = native.id;
    const deployment = registry.getSchemeDeployment(id, 'eip155/1');
    this.factory = (deployment?.anchor ?? schemeConstants().factory).toLowerCase();
    const capabilities: Readonly<Record<string, unknown>> =
      registry.getNetwork(id)?.capabilities ?? {};
    const height = capabilities['eip7708Logs'];
    if (typeof height === 'number') this.nativeLogsFrom = BigInt(height);
  }

  /**
   * Whether the registry says that logs show every transfer of native coin there, as EIP-7708 has it.
   * That only saves requests, as the logs of the block itself decide how it is read.
   */
  expectsNativeLogs(height: bigint): boolean {
    return this.nativeLogsFrom !== undefined && height >= this.nativeLogsFrom;
  }

  tokenAsset(contract: string): string {
    return `${this.id}/erc20:${contract}`;
  }
}
