import { base58 } from '@scure/base';
import {
  SubscribeRequest,
  SubscribeUpdate,
  type InstructionMessage,
  type SubscribeRequestMessage,
  type SubscribeUpdateMessage,
  type TokenBalanceMessage,
  type TransactionInfoMessage,
} from '../../libs/chain/src/families/yellowstone/messages.js';
import {
  grpcFrame,
  onGrpcMessage,
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../grpc-server.js';
import type { SolanaChain } from './solana-chain.js';
import type { RpcCompiledInstruction, RpcTokenBalance, RpcTransaction } from './solana-vm.js';

export interface YellowstoneNode extends GrpcTestServer {
  readonly requests: readonly SubscribeRequestMessage[];
}

/** A Yellowstone gRPC server that sends the given slots of a scripted chain to every subscriber. */
export async function startYellowstoneNode(
  chain: SolanaChain,
  slots: readonly number[],
): Promise<YellowstoneNode> {
  const server = await startGrpcServer();
  const requests: SubscribeRequestMessage[] = [];
  server.handle = (stream) => {
    let isSubscribed = false;
    startResponse(stream);
    onGrpcMessage(stream, (message) => {
      const request = SubscribeRequest.fromBinary(message);
      if (request.ping !== undefined) return;
      requests.push(request);
      if (isSubscribed) return;
      isSubscribed = true;
      for (const update of slots.flatMap((slot) => blockUpdates(chain, slot))) {
        stream.write(grpcFrame(SubscribeUpdate.toBinary({ update })));
      }
    });
  };
  return Object.assign(server, { requests });
}

function blockUpdates(chain: SolanaChain, slot: number): SubscribeUpdateMessage['update'][] {
  const block = chain.blockAt(slot);
  return [
    ...block.transactions.map((tx) => ({
      oneofKind: 'transaction' as const,
      transaction: { slot: BigInt(slot), transaction: toTransactionInfo(tx) },
    })),
    {
      oneofKind: 'blockMeta',
      blockMeta: {
        slot: BigInt(slot),
        blockhash: block.hash,
        blockTime: { timestamp: BigInt(block.time) },
        parentSlot: BigInt(block.parentSlot),
        parentBlockhash: block.parentHash,
      },
    },
  ];
}

function toTransactionInfo({ transaction, meta }: RpcTransaction): TransactionInfoMessage {
  const [signature = ''] = transaction.signatures;
  return {
    signature: base58.decode(signature),
    transaction: {
      message: {
        accountKeys: transaction.message.accountKeys.map(base58.decode),
        instructions: transaction.message.instructions.map(toInstruction),
      },
    },
    meta: {
      ...(meta.err === null ? {} : { err: {} }),
      preBalances: meta.preBalances.map(BigInt),
      postBalances: meta.postBalances.map(BigInt),
      innerInstructions: meta.innerInstructions.map(({ index, instructions }) => ({
        index,
        instructions: instructions.map((ix) => ({
          ...toInstruction(ix),
          stackHeight: ix.stackHeight,
        })),
      })),
      innerInstructionsNone: false,
      preTokenBalances: meta.preTokenBalances.map(toTokenBalance),
      postTokenBalances: meta.postTokenBalances.map(toTokenBalance),
      loadedWritableAddresses: meta.loadedAddresses.writable.map(base58.decode),
      loadedReadonlyAddresses: meta.loadedAddresses.readonly.map(base58.decode),
    },
  };
}

function toInstruction(ix: RpcCompiledInstruction): InstructionMessage {
  return {
    programIdIndex: ix.programIdIndex,
    accounts: Uint8Array.from(ix.accounts),
    data: base58.decode(ix.data),
  };
}

function toTokenBalance(balance: RpcTokenBalance): TokenBalanceMessage {
  const { accountIndex, mint, owner, programId, uiTokenAmount } = balance;
  return { accountIndex, mint, owner, programId, uiTokenAmount: { amount: uiTokenAmount.amount } };
}
