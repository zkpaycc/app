export type Transaction = {
  block: number;
  hash: string;
  from: string;
  to: string;
  amount: string;
  tokenAddress?: string;
  timestamp: number;
};
