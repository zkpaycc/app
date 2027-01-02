import { randomInt } from 'node:crypto';
import { bcs } from '@mysten/sui/bcs';
import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions';
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/chains/sui';
import type { TransferItem as DueBalance } from '../../core/adapter.js';
import { addSweep, type Coin, type SuiContract } from './sui-package.js';

const NONCES = 2 ** 32;
const INTENT = { scope: { TransactionData: true }, version: { V0: true }, appId: { Sui: true } };

export interface SweepTerms {
  readonly contract: SuiContract;
  readonly chain: string;
  readonly epoch: bigint;
  readonly gasPrice: bigint;
  readonly wallet: string;
  readonly gasCoins: readonly Coin[];
}

export interface SuiSweepEntry {
  readonly balance: DueBalance;
  readonly coins: readonly Coin[];
  readonly includeBalance: boolean;
}

export function buildSweepBatch(
  entries: readonly SuiSweepEntry[],
  gasBudget: bigint,
  terms: SweepTerms,
): Promise<Uint8Array> {
  const tx = new Transaction();
  for (const { balance, coins, includeBalance } of entries) {
    addSweep(tx, balance, coins, terms.contract, includeBalance);
  }
  if (terms.gasCoins.length > 0) moveRestOfGasToAddressBalance(tx, terms.wallet);
  setTerms(tx, gasBudget, terms);
  return tx.build();
}

export function buildSweep(
  balance: DueBalance,
  coins: readonly Coin[],
  gasBudget: bigint,
  terms: SweepTerms,
  includeBalance = true,
): Promise<Uint8Array> {
  return buildSweepBatch([{ balance, coins, includeBalance }], gasBudget, terms);
}

function moveRestOfGasToAddressBalance(tx: Transaction, wallet: string): void {
  tx.moveCall({
    target: '0x2::coin::send_funds',
    typeArguments: [SUI_NATIVE_COIN_TYPE],
    arguments: [tx.gas, tx.pure.address(wallet)],
  });
}

/** The nonce keeps a second sweep of the same deposit from being the same transaction. */
function setTerms(
  tx: Transaction,
  gasBudget: bigint,
  { chain, epoch, gasPrice, wallet, gasCoins }: SweepTerms,
): void {
  tx.setSender(wallet);
  tx.setGasPrice(gasPrice);
  tx.setGasBudget(gasBudget);
  tx.setGasPayment([...gasCoins]);
  tx.setExpiration({
    ValidDuring: {
      minEpoch: epoch.toString(10),
      maxEpoch: (epoch + 1n).toString(10),
      minTimestamp: null,
      maxTimestamp: null,
      chain,
      nonce: randomInt(NONCES),
    },
  });
}

export function encodeSigned(
  transaction: Uint8Array,
  signature: string,
): { readonly rawTx: Buffer; readonly txHash: string } {
  const signed = bcs.SenderSignedTransaction.serialize({
    intentMessage: { intent: INTENT, value: bcs.TransactionData.parse(transaction) },
    txSignatures: [signature],
  });
  return {
    rawTx: Buffer.from(signed.toBytes()),
    txHash: TransactionDataBuilder.getDigestFromBytes(transaction),
  };
}

export function decodeSigned(signed: Uint8Array): {
  readonly transaction: Uint8Array;
  readonly signatures: string[];
} {
  const { intentMessage, txSignatures } = bcs.SenderSignedTransaction.parse(signed);
  return {
    transaction: bcs.TransactionData.serialize(intentMessage.value).toBytes(),
    signatures: txSignatures,
  };
}
