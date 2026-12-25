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
  type Signature,
  type Transaction,
} from '@solana/kit';
import { FailedTransactionMetadata, type TransactionMetadata } from 'litesvm';
import type { SolanaVm } from './solana-vm.js';

const VALID_FOR_BLOCKS = 150;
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

interface SignatureStatus {
  readonly slot: number;
  readonly err: unknown;
  readonly confirmationStatus: 'processed' | 'confirmed' | 'finalized';
}

class RpcError extends Error {}

export class SolanaNode {
  readonly calls: RecordedCall[] = [];
  readonly statuses = new Map<string, SignatureStatus>();
  confirmationStatus: SignatureStatus['confirmationStatus'] = 'confirmed';
  /** Takes transactions but never runs them, as a crowded chain does. */
  isCrowded = false;
  refusal: string | null = null;
  answerAfterMs = 0;
  /** Laid over what the simulation really gives. */
  simulationChange: object = {};

  private readonly server: Server;
  private readonly failing = new Set<string>();
  private height = 1_000;

  private constructor(private readonly vm: SolanaVm) {
    this.server = createServer((request, response) => {
      void json(request).then(async (body) => {
        const { method, params } = body as RpcCall;
        this.calls.push({ method, params, headers: request.headers });
        if (this.failing.has(method)) {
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

  failMethods(...methods: readonly string[]): void {
    for (const method of methods) this.failing.add(method);
  }

  recover(): void {
    this.failing.clear();
  }

  outliveTransactions(): void {
    this.height += VALID_FOR_BLOCKS + 1;
    this.vm.svm.expireBlockhash();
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
      case 'getBlockHeight':
        return this.height;
      case 'getBalance':
        return this.withContext(lamportsOf(this.vm, first as string));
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
        return this.withContext(
          (first as readonly string[]).map((signature) => this.statuses.get(signature) ?? null),
        );
      default:
        throw new Error(`The test node does not know ${method}`);
    }
  }

  private withContext(value: unknown): object {
    return { context: { apiVersion: '4.5.0', slot: this.height }, value };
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
    const preBalances = staticAccounts.map((account) => lamportsOf(this.vm, account));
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
    this.statuses.set(signature, {
      slot: this.height,
      err: outcome instanceof FailedTransactionMetadata ? errorOf(outcome) : null,
      confirmationStatus: this.confirmationStatus,
    });
    return signature;
  }
}

function decode(wire: string): Transaction {
  return getTransactionDecoder().decode(getBase64Encoder().encode(wire));
}

function lamportsOf(vm: SolanaVm, wallet: string): number {
  return Number(vm.svm.getBalance(address(wallet)) ?? 0n);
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
