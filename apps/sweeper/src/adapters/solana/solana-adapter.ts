import { solanaSigningDriver } from '@app/signing';
import { address, type Address, type BlockhashLifetimeConstraint } from '@solana/kit';
import { encodeId } from '@zkpay/core';
import { parseSolanaLogLines } from '@zkpay/sdk/solana';
import type {
  AdapterCapabilities,
  BlockchainSweepAdapter,
  BroadcastOutcome,
  ClaimedBalance,
  DueBalance,
  InFlightRecord,
  InFlightStatus,
  InspectOutcome,
  PreparedBalance,
  SignedTx,
  SweepAdapterOptions,
  SweepContext,
} from '../../core/adapter.js';
import { cannotPay } from '../../core/error-policy.js';
import { SolanaChain } from './solana-chain.js';
import {
  EXPIRED,
  MOST_COMPUTE_UNITS,
  budgetFor,
  priorityFeeOf,
  type ComputeBudget,
} from './solana-fees.js';
import { findMintProblem, type SolanaAccount } from './solana-mint.js';
import {
  compileSweep,
  encodeSigned,
  mintOf,
  sweepCoin,
  sweepToken,
  type SweepCall,
  type SweepParties,
} from './solana-transaction.js';

/** Never spent, so that no sweep can fail because we lack the rent of an account that it opens. */
const RESERVE_LAMPORTS = 10_000_000n;
const TRIAL_BUDGET: ComputeBudget = { units: MOST_COMPUTE_UNITS, price: 0n };

const SOLANA_CAPABILITIES: AdapterCapabilities = {
  maxBatchSize: 1,
  workerConcurrency: 16,
  accountModel: 'expiry',
  supportsReplacement: false,
  supportsCancel: false,
  synchronousFinality: false,
};

/** Short TTL so 16 parallel workers share 1 blockhash & mint read per second without staleness. */
const CONTEXT_CACHE_TTL_MS = 1_000;

export interface SolanaContext extends SweepContext {
  readonly wallet: Address;
  readonly parties: SweepParties;
  readonly lifetime: BlockhashLifetimeConstraint;
  readonly mints: ReadonlyMap<Address, SolanaAccount>;
}

export interface SolanaPreparedBalance extends PreparedBalance {
  readonly call: SweepCall;
  readonly budget: ComputeBudget;
  readonly feeCap: bigint;
}

export class SolanaSweepAdapter
  implements BlockchainSweepAdapter<SolanaPreparedBalance, SolanaContext>
{
  readonly family = 'solana';
  readonly network: string;
  readonly capabilities = SOLANA_CAPABILITIES;

  private readonly chain: SolanaChain;
  private readonly program: Address;
  private readonly treasury: Address;
  private cachedLifetime: { value: BlockhashLifetimeConstraint; expiresAtMs: number } | null = null;
  private lifetimeInFlight: Promise<BlockhashLifetimeConstraint> | null = null;
  private fundsInFlight = new Map<string, Promise<bigint>>();
  private cachedMints = new Map<Address, { account: SolanaAccount | undefined; expiresAtMs: number }>();

  constructor(private readonly options: SweepAdapterOptions) {
    const { network, registry, pool } = options;
    this.network = network;
    const deployment = registry.getSchemeDeployment(network, 'solana/1');
    if (deployment === undefined) throw new Error(`No program is known for ${network}`);
    this.program = address(deployment.anchor);
    this.treasury = address(deployment.treasury);
    this.chain = new SolanaChain(pool);
  }

  getOperatorAddress(): Promise<string> {
    return this.options.signing.getAddress(solanaSigningDriver);
  }

  async readContext(
    walletStr: string,
    inFlightFeeCaps: bigint,
    _inFlightCount: number,
    balances: readonly DueBalance[],
  ): Promise<SolanaContext> {
    const wallet = address(walletStr);
    const mintAddresses = [...new Set(balances.map(mintOf).filter((mint) => mint !== null))];
    const [funds, lifetime, mints] = await Promise.all([
      this.readFundsCoalesced(wallet),
      this.readLifetimeCached(),
      this.readMintsCached(mintAddresses),
    ]);
    const spendableNative = funds - inFlightFeeCaps - RESERVE_LAMPORTS;
    if (spendableNative <= 0n) throw cannotPay(wallet);

    return {
      wallet,
      parties: { program: this.program, treasury: this.treasury, wallet },
      lifetime,
      mints,
      spendableNative,
    };
  }

  private readFundsCoalesced(wallet: Address): Promise<bigint> {
    const existing = this.fundsInFlight.get(wallet);
    if (existing !== undefined) return existing;
    const pending = this.chain.readFunds(wallet).finally(() => {
      if (this.fundsInFlight.get(wallet) === pending) this.fundsInFlight.delete(wallet);
    });
    this.fundsInFlight.set(wallet, pending);
    return pending;
  }

  private async readLifetimeCached(): Promise<BlockhashLifetimeConstraint> {
    if (this.cachedLifetime !== null && Date.now() < this.cachedLifetime.expiresAtMs) {
      return this.cachedLifetime.value;
    }
    if (this.lifetimeInFlight !== null) return this.lifetimeInFlight;
    const pending = this.chain
      .readLifetime()
      .then((value) => {
        this.cachedLifetime = { value, expiresAtMs: Date.now() + CONTEXT_CACHE_TTL_MS };
        return value;
      })
      .finally(() => {
        if (this.lifetimeInFlight === pending) this.lifetimeInFlight = null;
      });
    this.lifetimeInFlight = pending;
    return pending;
  }

  private async readMintsCached(
    mintAddresses: readonly Address[],
  ): Promise<Map<Address, SolanaAccount>> {
    const result = new Map<Address, SolanaAccount>();
    if (mintAddresses.length === 0) return result;
    const now = Date.now();
    const missing: Address[] = [];
    for (const mint of mintAddresses) {
      const hit = this.cachedMints.get(mint);
      if (hit !== undefined && now < hit.expiresAtMs) {
        if (hit.account !== undefined) result.set(mint, hit.account);
      } else {
        missing.push(mint);
      }
    }
    if (missing.length > 0) {
      const fresh = await this.chain.readAccounts(missing);
      const expiresAtMs = Date.now() + CONTEXT_CACHE_TTL_MS;
      for (const mint of missing) {
        const account = fresh.get(mint);
        this.cachedMints.set(mint, { account, expiresAtMs });
        if (account !== undefined) result.set(mint, account);
      }
    }
    return result;
  }

  async inspectBalance(
    balance: DueBalance,
    context: SolanaContext,
  ): Promise<InspectOutcome<SolanaPreparedBalance>> {
    const mint = mintOf(balance);
    if (mint === null) {
      return this.tryOut(sweepCoin(balance, context.parties), balance, context);
    }
    const account = context.mints.get(mint);
    if (account === undefined) return { kind: 'failed', reason: 'The mint does not exist' };
    const problem = findMintProblem(account);
    if (problem !== null) return { kind: 'failed', reason: problem };
    const token = { mint, tokenProgram: address(account.owner) };
    return this.tryOut(sweepToken(balance, context.parties, token), balance, context);
  }

  async buildAndSign(
    items: readonly SolanaPreparedBalance[],
    context: SolanaContext,
  ): Promise<SignedTx> {
    const [item] = items;
    if (item === undefined) throw new Error('Solana sweep requires exactly one prepared balance');
    const { balance, call, budget, feeCap } = item;
    // Compile with the freshest blockhash/lifetime read inside signGate.
    const transaction = compileSweep(call, {
      wallet: context.wallet,
      lifetime: context.lifetime,
      budget,
    });
    const { signature } = await this.options.signing.signSweep(solanaSigningDriver, {
      network: this.network,
      paymentIds: [encodeId(balance.idBytes)],
      message: Uint8Array.from(transaction.messageBytes),
      costLamports: feeCap,
    });
    const encoded = encodeSigned(transaction, context.wallet, signature);
    return {
      ...encoded,
      signerAddress: context.wallet,
      feeCap,
      validUntil: transaction.lifetimeConstraint.lastValidBlockHeight.toString(10),
    };
  }

  /** Blocks take it for about a minute only, so node refusals stay unclear until blockhash expiry. */
  async broadcast(rawTx: Buffer): Promise<BroadcastOutcome> {
    const result = await this.chain.send(rawTx);
    if (result.reception === 'accepted') return { kind: 'accepted' };
    return { kind: 'unclear', reason: result.reason };
  }

  async checkInFlight(
    versions: readonly InFlightRecord[],
    _claimedBalances: readonly ClaimedBalance[],
  ): Promise<InFlightStatus> {
    const tx = versions[0];
    if (tx === undefined) return { kind: 'expired', reason: EXPIRED, isLifetimeExpiry: true };

    const { height, statuses } = await this.chain.readStatuses([tx.txHash]);
    const status = statuses.get(tx.txHash);
    if (status === undefined) {
      if (height > BigInt(tx.validUntil ?? 0)) {
        // Invalidate cached blockhash so the urgent retry immediately pulls a fresh lifetime.
        this.cachedLifetime = null;
        return { kind: 'expired', reason: EXPIRED, isLifetimeExpiry: true };
      }
      return { kind: 'pending', shouldResend: true };
    }
    if (status.confirmationStatus === 'processed') {
      return { kind: 'pending', shouldResend: false };
    }
    return {
      kind: 'mined',
      outcome: {
        txHash: tx.txHash,
        succeeded: status.error === null,
        ...(status.error !== null && { revertReason: `The transaction failed: ${status.error}` }),
      },
    };
  }

  private async tryOut(
    call: SweepCall,
    balance: DueBalance,
    { wallet, lifetime }: SolanaContext,
  ): Promise<InspectOutcome<SolanaPreparedBalance>> {
    const { asset, lastError } = balance;
    const simulation = await this.chain.simulate(
      compileSweep(call, { wallet, lifetime, budget: TRIAL_BUDGET }),
    );
    if (simulation.error !== null) {
      return { kind: 'failed', reason: `The sweep would fail: ${simulation.error}` };
    }
    const { logs, units, feeLamports, lamportChanges } = simulation;
    const [record] = parseSolanaLogLines(logs);
    if (record === undefined) return { kind: 'skip', reason: 'empty_deposit_on_chain' };
    if (record.kind === 'deferred') {
      return { kind: 'failed', reason: `The program holds the money back: ${record.reason}` };
    }

    const budget = budgetFor(units, lastError);
    const rent = call.opens === null ? 0n : (lamportChanges.get(call.opens) ?? 0n);
    const feeCap = feeLamports + rent + priorityFeeOf(budget);
    const amount = record.merchantAmount + record.fee;
    if (record.feeTo === 'destination') {
      this.options.logger.warn('treasury_gets_no_fee', { network: this.network, asset });
    }
    return {
      kind: 'ready',
      prepared: {
        balance,
        call,
        budget,
        feeCap,
        onChainAmount: amount,
        estimatedCostNative: feeCap,
        maxFeeNative: feeCap,
      },
    };
  }
}
