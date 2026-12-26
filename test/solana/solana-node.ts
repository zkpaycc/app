import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { setTimeout as wait } from 'node:timers/promises';
import {
  address,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type Address,
  type Signature,
  type Transaction,
} from '@solana/kit';
import { FailedTransactionMetadata, type TransactionMetadata } from 'litesvm';
import type { SolanaVm } from './solana-vm.js';

const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const VALID_FOR_BLOCKS = 150;
export const FINAL_AFTER_BLOCKS = 32;
const LAMPORTS_PER_SIGNATURE = 5_000;
const ERROR_NAMES: Readonly<Record<number, string>> = {
  2: 'AccountNotFound',
  4: 'InsufficientFundsForFee',
  6: 'AlreadyProcessed',
  7: 'BlockhashNotFound',
};

interface RpcCall {
  readonly method: string;
  readonly params: readonly unknown[];
}

interface RecordedCall extends RpcCall {
  readonly headers: IncomingHttpHeaders;
}

class RpcError extends Error {}

export class SolanaNode {
  readonly calls: RecordedCall[] = [];
  /** The error of each transaction that is in a block, or null, by signature. */
  readonly outcomes = new Map<string, unknown>();
  confirmationStatus: 'processed' | 'confirmed' = 'confirmed';
  /** Takes transactions but never runs them, as a crowded chain does. */
  isCrowded = false;
  isBrokenFor: (call: RpcCall) => boolean = () => false;
  refusal: string | null = null;
  answerAfterMs = 0;
  /** Laid over what the simulation really gives. */
  simulationChange: object = {};

  private readonly server: Server;
  private height = 1_000;

  private constructor(private readonly vm: SolanaVm) {
    this.server = createServer((request, response) => {
      void json(request).then(async (body) => {
        const { method, params } = body as RpcCall;
        this.calls.push({ method, params, headers: request.headers });
        if (this.isBrokenFor({ method, params })) {
          response.writeHead(502).end('Bad gateway');
          return;
        }
        if (this.answerAfterMs > 0) await wait(this.answerAfterMs);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...this.answer(method, params) }));
      });
    });
  }

  static async start(vm: SolanaVm): Promise<SolanaNode> {
    const node = new SolanaNode(vm);
    await new Promise<void>((resolve) => node.server.listen(0, '127.0.0.1', resolve));
    return node;
  }

  get url(): string {
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }

  get sent(): readonly RecordedCall[] {
    return this.calls.filter(({ method }) => method === 'sendTransaction');
  }

  /** Until a block that is too late for all transactions so far is final. */
  outliveTransactions(): void {
    this.mineBlocks(VALID_FOR_BLOCKS + 1 + FINAL_AFTER_BLOCKS);
    this.vm.svm.expireBlockhash();
  }

  mineBlocks(count: number): void {
    this.height += count;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private answer(method: string, params: readonly unknown[]): object {
    try {
      return { result: this.run(method, params) };
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return { error: { code: -32002, message: error.message } };
    }
  }

  private run(method: string, [first]: readonly unknown[]): unknown {
    const { svm } = this.vm;
    switch (method) {
      case 'getGenesisHash':
        return DEVNET_GENESIS_HASH;
      case 'getBlockHeight': {
        const { commitment } = first as { readonly commitment: string };
        return commitment === 'finalized' ? this.height - FINAL_AFTER_BLOCKS : this.height;
      }
      case 'getBalance':
        return this.withContext(this.readLamports(address(first as string)));
      case 'getLatestBlockhash':
        return this.withContext({
          blockhash: svm.latestBlockhash(),
          lastValidBlockHeight: this.height + VALID_FOR_BLOCKS,
        });
      case 'getMultipleAccounts':
        return this.withContext((first as readonly string[]).map((key) => this.readAccount(key)));
      case 'simulateTransaction':
        return this.withContext({
          ...this.simulate(decode(first as string)),
          ...this.simulationChange,
        });
      case 'sendTransaction':
        return this.send(decode(first as string));
      case 'getSignatureStatuses':
        return this.withContext((first as readonly string[]).map((key) => this.readStatus(key)));
      default:
        throw new Error(`The test node does not know ${method}`);
    }
  }

  private withContext(value: unknown): object {
    return { context: { apiVersion: '4.5.0', slot: this.height }, value };
  }

  private readLamports(owner: Address): number {
    return Number(this.vm.lamportBalance(owner));
  }

  private readStatus(signature: string): object | null {
    if (!this.outcomes.has(signature)) return null;
    return { err: this.outcomes.get(signature), confirmationStatus: this.confirmationStatus };
  }

  private readAccount(key: string): object | null {
    const account = this.vm.svm.getAccount(address(key));
    if (!account.exists) return null;
    const { lamports, programAddress, data } = account;
    return {
      lamports: Number(lamports),
      owner: programAddress,
      data: [Buffer.from(data).toString('base64'), 'base64'],
    };
  }

  private simulate(transaction: Transaction): object {
    const { svm } = this.vm;
    const { staticAccounts } = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes,
    );
    const preBalances = staticAccounts.map((account) => this.readLamports(account));
    svm.withSigverify(false).withBlockhashCheck(false);
    const outcome = svm.simulateTransaction(transaction);
    svm.withSigverify(true).withBlockhashCheck(true);
    if (outcome instanceof FailedTransactionMetadata) {
      return { ...describe(outcome.meta()), err: errorOf(outcome) };
    }
    const after = new Map(outcome.postAccounts().map((account) => [account.address, account]));
    return {
      ...describe(outcome.meta()),
      err: null,
      fee: LAMPORTS_PER_SIGNATURE,
      preBalances,
      postBalances: staticAccounts.map((account, index) =>
        Number(after.get(account)?.lamports ?? preBalances[index]),
      ),
    };
  }

  private send(transaction: Transaction): Signature {
    if (this.refusal !== null) throw new RpcError(this.refusal);
    const signature = getSignatureFromTransaction(transaction);
    const preflight = this.vm.svm.simulateTransaction(transaction);
    if (preflight instanceof FailedTransactionMetadata) {
      throw new RpcError(`Transaction simulation failed: ${JSON.stringify(errorOf(preflight))}`);
    }
    if (this.isCrowded) return signature;
    const outcome = this.vm.svm.sendTransaction(transaction);
    this.outcomes.set(
      signature,
      outcome instanceof FailedTransactionMetadata ? errorOf(outcome) : null,
    );
    return signature;
  }
}

function decode(wire: string): Transaction {
  return getTransactionDecoder().decode(getBase64Encoder().encode(wire));
}

function describe(meta: TransactionMetadata): object {
  return { logs: meta.logs(), unitsConsumed: Number(meta.computeUnitsConsumed()) };
}

function errorOf(outcome: FailedTransactionMetadata): unknown {
  const error = outcome.err();
  if (typeof error === 'number') return ERROR_NAMES[error] ?? `Error ${String(error)}`;
  if (!('err' in error)) return error.toString();
  const cause = error.err();
  const detail = typeof cause === 'object' && 'code' in cause ? { Custom: cause.code } : String(cause);
  return { InstructionError: [error.index, detail] };
}
