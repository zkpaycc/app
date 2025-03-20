import { Transaction } from '@zkpay/core';

export type TransactionStatus =
  | 'waiting'
  | 'partial'
  | 'pending'
  | 'received'
  | 'confirming'
  | 'confirmed';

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
  status: TransactionStatus;
  transactions: Transaction[];
};

export type StatusConfig = {
  color: string;
  text: string;
};
