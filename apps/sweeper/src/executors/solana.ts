import type { OperatorTxEntity } from '@app/db';
import { mapConcurrently } from '@app/domain';
import { solanaSigningDriver } from '@app/signing';
import { address, type Address } from '@solana/kit';
import { encodeId } from '@zkpay/core';
import type { DueBalance } from '../sweep-store.js';
import type { CanSign, SweepExecutor, SweepExecutorOptions } from './contract.js';
import { CONCURRENCY } from './inspection.js';
import { SolanaChain, type SignatureStatus } from './solana-chain.js';
import { EXPIRED } from './solana-fees.js';
import { inspect, type SolanaSweep } from './solana-inspection.js';
import { encodeSigned } from './solana-transaction.js';
import { cannotPay, spendableOf, takeAffordable } from './wallet.js';

const MOST_IN_FLIGHT = 50;
/** Never spent, so that no sweep can fail because we lack the rent of an account that it opens. */
const RESERVE_LAMPORTS = 10_000_000n;

export class SolanaSweepExecutor implements SweepExecutor {
  private readonly chain: SolanaChain;
  private readonly program: Address;
  private readonly treasury: Address;

  constructor(private readonly options: SweepExecutorOptions) {
    const { network, registry, pool } = options;
    const deployment = registry.getSchemeDeployment(network, 'solana/1');
    if (deployment === undefined) throw new Error(`No program is known for ${network}`);
    this.program = address(deployment.anchor);
    this.treasury = address(deployment.treasury);
    this.chain = new SolanaChain(pool);
  }

  async trackInFlight(): Promise<number> {
    const { store } = this.options;
    const inFlight = await store.listInFlight();
    if (inFlight.length === 0) return MOST_IN_FLIGHT;
    const { height, statuses } = await this.chain.readStatuses(
      inFlight.map(({ txHash }) => txHash),
    );
    await mapConcurrently(inFlight, CONCURRENCY, (transaction) =>
      this.track(transaction, statuses.get(transaction.txHash), height),
    );
    return MOST_IN_FLIGHT - (await store.listInFlight()).length;
  }

  async sweep(balances: readonly DueBalance[], canSign: CanSign): Promise<void> {
    const { network, signing, store, economics, logger } = this.options;
    const wallet = address(await signing.getAddress(solanaSigningDriver));
    const spendable = await this.readSpendable(wallet);
    if (spendable <= 0n) throw cannotPay(wallet);

    const { sweeps, failures, postponed } = await inspect(balances, {
      network,
      chain: this.chain,
      economics,
      logger,
      parties: { program: this.program, treasury: this.treasury, wallet },
      lifetime: await this.chain.readLifetime(),
    });
    await store.fail(failures);
    await store.postpone(postponed);

    const affordable = takeAffordable(sweeps, spendable);
    await mapConcurrently(affordable, CONCURRENCY, (sweep) => this.sweepOne(sweep, wallet, canSign));
    if (affordable.length < sweeps.length) throw cannotPay(wallet);
  }

  private async readSpendable(wallet: Address): Promise<bigint> {
    const funds = await this.chain.readFunds(wallet);
    return spendableOf(funds, await this.options.store.listInFlight()) - RESERVE_LAMPORTS;
  }

  private async track(
    transaction: OperatorTxEntity,
    status: SignatureStatus | undefined,
    height: bigint,
  ): Promise<void> {
    const { store } = this.options;
    if (status === undefined) {
      if (height <= BigInt(transaction.validUntil ?? 0)) await this.send(transaction);
      else await store.expire([transaction], EXPIRED);
    } else if (status.confirmationStatus !== 'processed') {
      await store.settle([transaction], {
        txHash: transaction.txHash,
        ...(status.err === null
          ? {}
          : { revertReason: `The transaction failed: ${JSON.stringify(status.err)}` }),
      });
    }
  }

  private async sweepOne(
    { balance, transaction, feeCap }: SolanaSweep,
    wallet: Address,
    canSign: CanSign,
  ): Promise<void> {
    if (!canSign()) return;
    const { signing, store, network } = this.options;
    const { signature } = await signing.signSweep(solanaSigningDriver, {
      network,
      paymentIds: [encodeId(balance.idBytes)],
      message: Uint8Array.from(transaction.messageBytes),
      costLamports: feeCap,
    });
    const stored = await store.reserve(
      {
        ...encodeSigned(transaction, wallet, signature),
        signerAddress: wallet,
        feeCap: feeCap.toString(10),
        validUntil: transaction.lifetimeConstraint.lastValidBlockHeight.toString(10),
      },
      [balance],
    );
    await this.send(stored);
  }

  /** Blocks take it for about a minute only, so it is not given up when nodes refuse it. */
  private async send(transaction: OperatorTxEntity): Promise<void> {
    const result = await this.chain.send(transaction.rawTx);
    await this.options.store.recordReception(
      transaction,
      result.reception === 'refused' ? { ...result, reception: 'unclear' } : result,
    );
  }
}
