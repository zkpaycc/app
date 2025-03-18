import { Transaction } from '@zkpay/core';

export type ChannelResponse = {
  id: string;
  chainId: number;
  targetAddress: string;
  contractAddress: string;

  tokenAddress?: string;
  amount?: string;
  webhookUrl?: string;
  redirectUrl?: string;

  transactions: Transaction[];
};
