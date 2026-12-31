import { bcs } from '@mysten/sui/bcs';
import type { SuiClientTypes } from '@mysten/sui/client';
import type { Transaction } from '@mysten/sui/transactions';
import { SUI_NATIVE_COIN_TYPE, formatSuiAddress, schemeConstants } from '@zkpay/sdk/sui';
import type { TransferItem as DueBalance } from '../../core/adapter.js';

const COIN_ASSET = '/coin:';

const SweptEvent = bcs.struct('Swept', {
  registry: bcs.Address,
  deposit: bcs.Address,
  destination: bcs.Address,
  digest: bcs.byteVector(),
  coinType: bcs.string(),
  merchantAmount: bcs.u64(),
  feeAmount: bcs.u64(),
});

export interface Coin {
  readonly objectId: string;
  readonly version: string;
  readonly digest: string;
  readonly balance: bigint;
}

export interface SharedObject {
  readonly objectId: string;
  readonly initialSharedVersion: string;
}

export interface SuiContract {
  readonly packageId: string;
  readonly registry: SharedObject;
  readonly freezeList: SharedObject;
  readonly accumulatorRoot: SharedObject;
}

export function coinTypeOf(asset: string): string {
  const start = asset.indexOf(COIN_ASSET);
  if (start === -1) return SUI_NATIVE_COIN_TYPE;
  return decodeURIComponent(asset.slice(start + COIN_ASSET.length));
}

export function addSweep(
  tx: Transaction,
  { asset, digest, destination }: DueBalance,
  coins: readonly Coin[],
  contract: SuiContract,
  includeBalance = true,
): void {
  const module = moduleOf(contract.packageId);
  const coinType = coinTypeOf(asset);
  const typeArguments = [coinType];
  const parties = [
    tx.sharedObjectRef({ ...contract.registry, mutable: true }),
    tx.sharedObjectRef({ ...contract.freezeList, mutable: false }),
  ];
  const payment = [
    tx.pure.address(formatSuiAddress(destination)),
    tx.pure.vector('u8', [...digest]),
  ];
  if (coins.length > 0) {
    const received = tx.makeMoveVec({
      type: `0x2::transfer::Receiving<0x2::coin::Coin<${coinType}>>`,
      elements: coins.map((coin) => tx.receivingRef(coin)),
    });
    tx.moveCall({
      target: `${module}::sweep_coins`,
      typeArguments,
      arguments: [...parties, received, ...payment],
    });
  }
  if (includeBalance) {
    const accumulatorRoot = tx.sharedObjectRef({ ...contract.accumulatorRoot, mutable: false });
    tx.moveCall({
      target: `${module}::sweep_balance`,
      typeArguments,
      arguments: [...parties, accumulatorRoot, ...payment],
    });
  }
}

export function sumSwept(
  events: readonly SuiClientTypes.Event[],
  packageId: string,
): { readonly merchantAmount: bigint; readonly feeAmount: bigint } {
  const sweptType = `${moduleOf(packageId)}::Swept`;
  const swept = events
    .filter(({ eventType }) => eventType === sweptType)
    .map((event) => SweptEvent.parse(event.bcs));
  return {
    merchantAmount: swept.reduce((sum, event) => sum + BigInt(event.merchantAmount), 0n),
    feeAmount: swept.reduce((sum, event) => sum + BigInt(event.feeAmount), 0n),
  };
}

function moduleOf(packageId: string): string {
  return `${packageId}::${schemeConstants().registryModule}`;
}
