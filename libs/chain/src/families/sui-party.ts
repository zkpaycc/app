import { GrpcTypes } from '@mysten/sui/grpc';
import { normalizeSuiAddress } from '@zkpay/sdk/sui';
import type { SuiBalanceChange } from './sui-checkpoint.js';

const SUI_COIN_TYPE = `${normalizeSuiAddress('0x2')}::coin::Coin`;
const COIN_GENERIC = /^([^<]+)<(.+)>$/;

/** Expands package addresses inside a Sui coin type (including nested generics) to 66-char form. */
export function toFullCoinType(coinType: string): string {
  const compact = coinType.trim().replace(/\s*([<>,])\s*/g, '$1');
  return compact.replace(
    /(^|[<,])(?:0x)?([0-9a-fA-F]{1,64})(?=::)/g,
    (_match, separator: string, hex: string) => `${separator}${normalizeSuiAddress(`0x${hex}`)}`,
  );
}

/** Extracts the normalized coin type `T` when `objectType` is `0x2::coin::Coin<T>`. */
function extractCoinType(objectType: string | undefined): string | undefined {
  if (objectType === undefined) return undefined;
  const match = COIN_GENERIC.exec(objectType.trim());
  if (match === null) return undefined;
  const outer = match[1];
  const inner = match[2];
  if (outer === undefined || inner === undefined) return undefined;
  if (toFullCoinType(outer) !== SUI_COIN_TYPE) return undefined;
  return toFullCoinType(inner);
}

function deltaKey(address: string, coinType: string): string {
  return `${normalizeSuiAddress(address)}|${toFullCoinType(coinType)}`;
}

function addDelta(map: Map<string, bigint>, address: string, coinType: string, delta: bigint): void {
  if (delta === 0n) return;
  const key = deltaKey(address, coinType);
  map.set(key, (map.get(key) ?? 0n) + delta);
}

/**
 * Per-transaction party-object (`CONSENSUS_ADDRESS`) coin balances from a checkpoint's
 * `objects.objects`, keyed by transaction digest then `normalizedAddress|fullCoinType`.
 * Exact for deposit addresses because deposits have no signing key and can never spend a party coin.
 */
export function checkpointPartyCoinDeltas(
  checkpoint: GrpcTypes.Checkpoint,
): Map<string, Map<string, bigint>> {
  const byTx = new Map<string, Map<string, bigint>>();
  for (const obj of checkpoint.objects?.objects ?? []) {
    if (obj.owner?.kind !== GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS) continue;
    const { address } = obj.owner;
    const txDigest = obj.previousTransaction;
    const { balance } = obj;
    if (address === undefined || txDigest === undefined || balance === undefined) continue;
    const coinType = extractCoinType(obj.objectType);
    if (coinType === undefined) continue;
    let deltas = byTx.get(txDigest);
    if (deltas === undefined) {
      deltas = new Map<string, bigint>();
      byTx.set(txDigest, deltas);
    }
    addDelta(deltas, address, coinType, balance);
  }
  return byTx;
}

/**
 * Exact net party-object (`CONSENSUS_ADDRESS`) coin balance deltas for a single transaction using
 * `effects.changed_objects` (input/output owners & versions) and `objects.objects` (coin type & balance).
 */
export function transactionPartyCoinDeltas(tx: GrpcTypes.ExecutedTransaction): Map<string, bigint> {
  const deltas = new Map<string, bigint>();
  const byRef = new Map<string, GrpcTypes.Object>();
  for (const obj of tx.objects?.objects ?? []) {
    if (obj.objectId === undefined || obj.version === undefined) continue;
    byRef.set(`${normalizeSuiAddress(obj.objectId)}@${String(obj.version)}`, obj);
  }

  for (const change of tx.effects?.changedObjects ?? []) {
    if (change.objectId === undefined) continue;
    const id = normalizeSuiAddress(change.objectId);
    if (
      change.outputOwner?.kind === GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS &&
      change.outputOwner.address !== undefined &&
      change.outputVersion !== undefined
    ) {
      const outObj = byRef.get(`${id}@${String(change.outputVersion)}`);
      const coinType = extractCoinType(outObj?.objectType ?? change.objectType);
      if (coinType !== undefined && outObj?.balance !== undefined) {
        addDelta(deltas, change.outputOwner.address, coinType, outObj.balance);
      }
    }
    if (
      change.inputOwner?.kind === GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS &&
      change.inputOwner.address !== undefined &&
      change.inputVersion !== undefined
    ) {
      const inObj = byRef.get(`${id}@${String(change.inputVersion)}`);
      const coinType = extractCoinType(inObj?.objectType ?? change.objectType);
      if (coinType !== undefined && inObj?.balance !== undefined) {
        addDelta(deltas, change.inputOwner.address, coinType, -inObj.balance);
      }
    }
  }
  return deltas;
}

/**
 * Removes party-object coin deltas from `balanceChanges`, keeping non-zero negative net amounts
 * (so `gasOwner` `netGas` adjustments stay exact) and emitting `-delta` for any remaining key
 * whose total balance change cancelled out (e.g. normal<->party conversion).
 */
export function subtractPartyCoinDeltas(
  changes: readonly SuiBalanceChange[],
  partyDeltas: ReadonlyMap<string, bigint> | undefined,
): SuiBalanceChange[] {
  if (partyDeltas === undefined || partyDeltas.size === 0) return [...changes];
  const remaining = new Map(partyDeltas);
  const adjusted: SuiBalanceChange[] = [];
  for (const change of changes) {
    const key = deltaKey(change.address, change.coinType);
    const partyDelta = remaining.get(key) ?? 0n;
    remaining.delete(key);
    const amount = change.amount - partyDelta;
    if (amount !== 0n) {
      adjusted.push({ ...change, amount });
    }
  }
  for (const [key, partyDelta] of remaining) {
    if (partyDelta === 0n) continue;
    const sep = key.indexOf('|');
    adjusted.push({
      address: key.slice(0, sep),
      coinType: key.slice(sep + 1),
      amount: -partyDelta,
    });
  }
  return adjusted;
}
