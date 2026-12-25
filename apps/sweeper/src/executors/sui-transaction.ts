import { randomInt } from 'node:crypto';
import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { SUI_NATIVE_COIN_TYPE, formatSuiAddress } from '@zkpay/sdk/sui';
import type { DueBalance } from '../sweep-store.js';

const COIN_ASSET = '/coin:';
const NONCES = 2 ** 32;
const INTENT = { scope: { TransactionData: true }, version: { V0: true }, appId: { Sui: true } };

export interface Coin {
  readonly objectId: string;
  readonly version: string;
  readonly digest: string;
  readonly balance: bigint;
}

export interface SharedObject {
  readonly objectId: string;
  readonly initialSharedVersion: string;
}

export interface SuiContract {
  readonly packageId: string;
  readonly registry: SharedObject;
  readonly freezeList: SharedObject;
  readonly accumulatorRoot: SharedObject;
}

export interface SweepTerms {
  readonly contract: SuiContract;
  readonly chain: string;
  readonly epoch: bigint;
  readonly gasPrice: bigint;
  readonly wallet: string;
  /** Without any, the address balance of the wallet pays for the gas. */
  readonly gasCoins: readonly Coin[];
}

export function coinTypeOf(asset: string): string {
  const start = asset.indexOf(COIN_ASSET);
  if (start === -1) return SUI_NATIVE_COIN_TYPE;
  return decodeURIComponent(asset.slice(start + COIN_ASSET.length));
}

/**
 * What is left of the gas coins goes into the address balance of the wallet, which can pay for many
 * sweeps at once. The nonce keeps a second sweep of the same deposit from being the same
 * transaction.
 */
export function buildSweep(
  { asset, digest, destination }: DueBalance,
  coins: readonly Coin[],
  gasBudget: bigint,
  { contract, chain, epoch, gasPrice, wallet, gasCoins }: SweepTerms,
): Promise<Uint8Array> {
  const tx = new Transaction();
  const coinType = coinTypeOf(asset);
  const typeArguments = [coinType];
  const parties = [
    tx.sharedObjectRef({ ...contract.registry, mutable: true }),
    tx.sharedObjectRef({ ...contract.freezeList, mutable: false }),
  ];
  const payment = [
    tx.pure.address(formatSuiAddress(destination)),
    tx.pure.vector('u8', [...digest]),
  ];
  if (coins.length > 0) {
    const received = tx.makeMoveVec({
      type: `0x2::transfer::Receiving<0x2::coin::Coin<${coinType}>>`,
      elements: coins.map((coin) => tx.receivingRef(coin)),
    });
    tx.moveCall({
      target: `${contract.packageId}::deposit::sweep_coins`,
      typeArguments,
      arguments: [...parties, ...payment, received],
    });
  }
  const accumulatorRoot = tx.sharedObjectRef({ ...contract.accumulatorRoot, mutable: false });
  tx.moveCall({
    target: `${contract.packageId}::deposit::sweep_balance`,
    typeArguments,
    arguments: [...parties, accumulatorRoot, ...payment],
  });
  if (gasCoins.length > 0) {
    tx.moveCall({
      target: '0x2::coin::send_funds',
      typeArguments: [SUI_NATIVE_COIN_TYPE],
      arguments: [tx.gas, tx.pure.address(wallet)],
    });
  }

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
  return tx.build();
}

export function encodeSigned(transaction: Uint8Array, signature: string): Buffer {
  const value = bcs.TransactionData.parse(transaction);
  return Buffer.from(
    bcs.SenderSignedTransaction.serialize({
      intentMessage: { intent: INTENT, value },
      txSignatures: [signature],
    }).toBytes(),
  );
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
