import { ChannelPaymentStatus, Transaction } from '@zkpay/core';

export type ChannelResponse = {
  id: string;
  chainId: number;
  targetAddress: string;
  contractAddress: string;

  status: ChannelPaymentStatus;

  tokenAddress?: string;
  amount?: string;
  webhookUrl?: string;
  redirectUrl?: string;

  transactions: Transaction[];
};
