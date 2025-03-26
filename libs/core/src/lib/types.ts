export enum TokenCategory {
  Native = 'Native',
  ERC20 = 'ERC20',
}

export type Token = {
  category: TokenCategory;
  address?: string;
};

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
