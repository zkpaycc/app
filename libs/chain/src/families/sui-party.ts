import { GrpcTypes } from '@mysten/sui/grpc';
import {
  extractSuiCoinType,
  normalizeSuiAddress,
  normalizeSuiCoinType,
  subtractSuiPartyCoinDeltas,
} from '@zkpay/chains/sui';
import type { SuiBalanceChange } from './sui-checkpoint.js';

function addDelta(map: Map<string, bigint>, address: string, coinType: string, delta: bigint): void {
  if (delta === 0n) return;
  const key = `${normalizeSuiAddress(address)}|${normalizeSuiCoinType(coinType)}`;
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
    const coinType = obj.objectType === undefined ? null : extractSuiCoinType(obj.objectType);
    if (coinType === null) continue;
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
      const outType = outObj?.objectType ?? change.objectType;
      const coinType = outType === undefined ? null : extractSuiCoinType(outType);
      if (coinType !== null && outObj?.balance !== undefined) {
        addDelta(deltas, change.outputOwner.address, coinType, outObj.balance);
      }
    }
    if (
      change.inputOwner?.kind === GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS &&
      change.inputOwner.address !== undefined &&
      change.inputVersion !== undefined
    ) {
      const inObj = byRef.get(`${id}@${String(change.inputVersion)}`);
      const inType = inObj?.objectType ?? change.objectType;
      const coinType = inType === undefined ? null : extractSuiCoinType(inType);
      if (coinType !== null && inObj?.balance !== undefined) {
        addDelta(deltas, change.inputOwner.address, coinType, -inObj.balance);
      }
    }
  }
  return deltas;
}

/**
 * Takes the party-object coins out of `balanceChanges`. A coin that only changed between normal and
 * party is in none of them, so it is added with its amount.
 */
export function subtractPartyCoinDeltas(
  changes: readonly SuiBalanceChange[],
  partyDeltas: ReadonlyMap<string, bigint> | undefined,
): SuiBalanceChange[] {
  return subtractSuiPartyCoinDeltas(changes, partyDeltas);
}
