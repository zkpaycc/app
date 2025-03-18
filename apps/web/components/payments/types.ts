import { Transaction } from '@zkpay/core';

export type TransactionStatus =
  | 'waiting'
  | 'partial'
  | 'pending'
  | 'received'
  | 'confirming'
  | 'confirmed';

export type PaymentData = {
  contractAddress: string;
  currency: string;
  totalAmount: string;
  receivedAmount: string;
  remainingAmount: string;
  referenceCode: string;
  status: TransactionStatus;
  transactions: Transaction[];
};

export type StatusConfig = {
  color: string;
  text: string;
};
