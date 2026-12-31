import { GrpcTypes } from '@mysten/sui/grpc';
import { nativeAssetId } from '@zkpay/core';
import { SUI_NATIVE_COIN_TYPE, normalizeSuiAddress } from '@zkpay/sdk/sui';
import { finalityOf } from '../finality.js';
import { GrpcChannels, GrpcStatusError } from '../grpc/channels.js';
import type { GetTransactionResult, TransactionTransfer } from '../transaction.js';
import type { GetTransactionContext } from './contract.js';
import {
  subtractPartyCoinDeltas,
  toFullCoinType,
  transactionPartyCoinDeltas,
} from './sui-party.js';

const GET_TRANSACTION = '/sui.rpc.v2.LedgerService/GetTransaction';
const GET_SERVICE_INFO = '/sui.rpc.v2.LedgerService/GetServiceInfo';
const GRPC_NOT_FOUND = 5;

const TRANSACTION_FIELDS = [
  'digest',
  'checkpoint',
  'transaction.sender',
  'transaction.gas_payment.owner',
  'effects.status',
  'effects.gas_used',
  'effects.changed_objects.object_id',
  'effects.changed_objects.input_version',
  'effects.changed_objects.input_owner',
  'effects.changed_objects.output_version',
  'effects.changed_objects.output_owner',
  'effects.changed_objects.object_type',
  'objects.objects.object_id',
  'objects.objects.version',
  'objects.objects.object_type',
  'objects.objects.balance',
  'balance_changes',
];

const NATIVE_COIN_TYPE = toFullCoinType(SUI_NATIVE_COIN_TYPE);

const sharedChannels = new GrpcChannels();

export async function getSuiTransaction({
  network,
  txHash,
  pool,
  registry,
  signal,
}: GetTransactionContext): Promise<GetTransactionResult> {
  const { caip2 } = network;
  const finality = finalityOf(registry, caip2);

  const withSignal = (providerSignal: AbortSignal): AbortSignal =>
    signal === undefined ? providerSignal : AbortSignal.any([providerSignal, signal]);

  const request = GrpcTypes.GetTransactionRequest.toBinary({
    digest: txHash,
    readMask: { paths: TRANSACTION_FIELDS },
  });

  let executed: GrpcTypes.ExecutedTransaction | undefined;
  try {
    executed = await pool.read<GrpcTypes.ExecutedTransaction | undefined>(
      'GetTransaction',
      {
        methodClass: 'transaction',
        requireTransport: 'grpc',
        isInconclusive: (value) => value === undefined,
      },
      async (provider, providerSignal) => {
        try {
          const responseBytes = await sharedChannels.unary(
            provider,
            GET_TRANSACTION,
            request,
            withSignal(providerSignal),
          );
          return GrpcTypes.GetTransactionResponse.fromBinary(responseBytes).transaction;
        } catch (error) {
          if (error instanceof GrpcStatusError && error.status === GRPC_NOT_FOUND) {
            return undefined;
          }
          throw error;
        }
      },
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 'unavailable', reason };
  }

  if (executed === undefined) {
    const headBlock = await readSuiCheckpointHeight(pool, withSignal);
    return { status: 'not_found', headBlock };
  }

  const checkpoint = executed.checkpoint;
  const blockNumber = checkpoint ?? 0n;
  const succeeded = executed.effects?.status?.success === true;
  const sender = executed.transaction?.sender
    ? normalizeSuiAddress(executed.transaction.sender)
    : null;

  let finalized = checkpoint !== undefined;
  if (finalized && finality.depth > 0n) {
    const headBlock = await readSuiCheckpointHeight(pool, withSignal);
    finalized = headBlock >= blockNumber + finality.depth;
  }

  const transfers: TransactionTransfer[] = [];
  if (succeeded) {
    const gasOwner = executed.transaction?.gasPayment?.owner
      ? normalizeSuiAddress(executed.transaction.gasPayment.owner)
      : sender;
    const gasUsed = executed.effects?.gasUsed;
    const netGas =
      gasUsed === undefined
        ? 0n
        : (gasUsed.computationCost ?? 0n) +
          (gasUsed.storageCost ?? 0n) -
          (gasUsed.storageRebate ?? 0n);
    const nativeAsset = registry.getNativeAsset(caip2)?.id ?? nativeAssetId('sui', caip2) ?? `${caip2}/slip44:784`;
    let gasAdjusted = false;

    const partyDeltas = transactionPartyCoinDeltas(executed);
    const adjustedChanges = subtractPartyCoinDeltas(
      executed.balanceChanges.flatMap(({ address, coinType, amount }) =>
        address === undefined || coinType === undefined || amount === undefined
          ? []
          : [{ address, coinType, amount: BigInt(amount) }],
      ),
      partyDeltas,
    );

    for (const change of adjustedChanges) {
      const to = normalizeSuiAddress(change.address);
      const asset = encodeSuiCoinCaip19(caip2, change.coinType);
      let amount = change.amount;
      if (
        !gasAdjusted &&
        gasUsed !== undefined &&
        gasOwner !== null &&
        to === gasOwner &&
        asset === nativeAsset
      ) {
        // The gas owner pays the gas, so its balance rose by that much less than it received.
        amount += netGas;
        gasAdjusted = true;
      }
      if (amount <= 0n) continue;
      transfers.push({
        asset,
        to,
        from: sender,
        amount,
        source: 'balance',
      });
    }
  }

  return {
    status: 'found',
    transaction: {
      network: caip2,
      txHash: executed.digest ?? txHash,
      status: succeeded ? 'succeeded' : 'failed',
      finalized,
      blockNumber,
      transfers,
    },
  };
}

async function readSuiCheckpointHeight(
  pool: GetTransactionContext['pool'],
  withSignal: (providerSignal: AbortSignal) => AbortSignal,
): Promise<bigint> {
  const request = GrpcTypes.GetServiceInfoRequest.toBinary({});
  return pool.read<bigint>(
    'GetServiceInfo',
    { methodClass: 'head', requireTransport: 'grpc' },
    async (provider, providerSignal) => {
      const response = await sharedChannels.unary(
        provider,
        GET_SERVICE_INFO,
        request,
        withSignal(providerSignal),
      );
      const { checkpointHeight } = GrpcTypes.GetServiceInfoResponse.fromBinary(response);
      return checkpointHeight ?? 0n;
    },
  );
}

function encodeSuiCoinCaip19(network: string, coinType: string): string {
  const fullType = toFullCoinType(coinType);
  return fullType === NATIVE_COIN_TYPE
    ? (nativeAssetId('sui', network) ?? `${network}/slip44:784`)
    : `${network}/coin:${encodeURIComponent(fullType)}`;
}
