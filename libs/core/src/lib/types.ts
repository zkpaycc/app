export enum TokenCategory {
  Native = 'native',
  ERC20 = 'erc20',
}

export type Token = {
  category: TokenCategory;
  address?: string;
};

export enum TransactionStatus {
  Pending = 'pending',
  Dropped = 'dropped', // chain reorganizations
  Confirmed = 'confirmed',
}

export type Transaction = {
  block: number;
  hash: string;
  from: string;
  to: string;
  amount: string;
  token: Token;
  timestamp: number;
};

export enum ChannelPaymentStatus {
  Active = 'active',
  Partial = 'partial',
  Received = 'received',
}
