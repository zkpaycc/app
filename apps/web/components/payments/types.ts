import { ChannelPaymentStatus, Transaction } from '@zkpay/core';

export enum OnChainTransactionStatus {
  Confirming = 'confirming',
  Confirmed = 'confirmed',
}

export type TransactionDisplayStatus =
  | ChannelPaymentStatus
  | OnChainTransactionStatus;

export type Token = {
  currency: string;
  decimals: number;
  address?: string;
};

export type PaymentData = {
  token: Token;
  amount: string;
  readableAmount: string;
  receivedAmount: string;
  readableReceivedAmount: string;
  remainingAmount: string;
  readableRemainingAmount: string;
  referenceCode: string;
  status: TransactionDisplayStatus;
  transactions: Transaction[];
};

export type StatusConfig = {
  color: string;
  text: string;
};
