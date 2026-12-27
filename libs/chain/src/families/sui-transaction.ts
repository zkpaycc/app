import { GrpcTypes } from '@mysten/sui/grpc';
import { SUI_NATIVE_COIN_TYPE, normalizeSuiAddress } from '@zkpay/sdk/sui';
import { finalityOf } from '../finality.js';
import { GrpcChannels, GrpcStatusError } from '../grpc/channels.js';
import type { GetTransactionResult, TransactionTransfer } from '../transaction.js';
import type { GetTransactionContext } from './contract.js';

const GET_TRANSACTION = '/sui.rpc.v2.LedgerService/GetTransaction';
const GET_SERVICE_INFO = '/sui.rpc.v2.LedgerService/GetServiceInfo';
const GRPC_NOT_FOUND = 5;

const TRANSACTION_FIELDS = [
  'digest',
  'checkpoint',
  'transaction.sender',
  'effects.status',
  'balance_changes',
];

const NATIVE_COIN_TYPE = toFullCoinType(SUI_NATIVE_COIN_TYPE);

/** Shared HTTP/2 gRPC channels per process so repeated lookups reuse open connections. */
const sharedChannels = new GrpcChannels();

/** Pure generic Sui transaction lookup over native HTTP/2 gRPC — zero zkpay business logic. */
export async function getSuiTransaction({
  network,
  txHash,
  pool,
  registry,
  confirmations,
  signal,
}: GetTransactionContext): Promise<GetTransactionResult> {
  const { caip2 } = network;
  const finality = finalityOf(registry, caip2, confirmations);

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
  if (finalized && finality.depth > 1n) {
    const headBlock = await readSuiCheckpointHeight(pool, withSignal);
    finalized = headBlock >= blockNumber + finality.depth;
  }

  const transfers: TransactionTransfer[] = [];
  if (succeeded) {
    for (const change of executed.balanceChanges) {
      if (change.address === undefined || change.coinType === undefined || change.amount === undefined) {
        continue;
      }
      const amount = BigInt(change.amount);
      if (amount <= 0n) continue;
      transfers.push({
        asset: encodeSuiCoinCaip19(caip2, change.coinType),
        to: normalizeSuiAddress(change.address),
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

function toFullCoinType(coinType: string): string {
  const compact = coinType.trim().replace(/\s*([<>,])\s*/g, '$1');
  return compact.replace(
    /(^|[<,])(?:0x)?([0-9a-fA-F]{1,64})(?=::)/g,
    (_match, separator: string, hex: string) => `${separator}${normalizeSuiAddress(`0x${hex}`)}`,
  );
}

function encodeSuiCoinCaip19(network: string, coinType: string): string {
  const fullType = toFullCoinType(coinType);
  return fullType === NATIVE_COIN_TYPE
    ? `${network}/slip44:784`
    : `${network}/coin:${encodeURIComponent(fullType)}`;
}
