import { useState, useCallback, useMemo } from 'react';
import { PaymentData, TransactionStatus } from '../components/payments/types';
import { API_CONFIG } from '@/app/config';
import {
  fromBaseUnits,
  getChainConfigOrThrow,
  ChainConfig,
  Transaction,
} from '@zkpay/core';
import { ethers } from 'ethers';

// ERC20 ABI - minimal interface for fetching token details
const ERC20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

interface RawPaymentData {
  chainId: number;
  contractAddress: string;
  tokenAddress?: string;
  amount: string;
  transactions?: Transaction[];
  reference_id?: string;
}

interface Token {
  currency: string;
  decimals: number;
}

const CONFIRMATION_THRESHOLD = 6;

// Cache for on-chain token data to avoid repeated calls
const tokenCache: Record<string, Token> = {};

const fetchTokenInfoOnChain = async (
  config: ChainConfig,
  tokenAddress: string
): Promise<Token> => {
  // Check cache first
  const cacheKey = `${config.chainId}-${tokenAddress.toLowerCase()}`;
  if (tokenCache[cacheKey]) {
    return tokenCache[cacheKey];
  }

  const provider = new ethers.JsonRpcProvider(config.httpRPC, config.chainId, {
    staticNetwork: true,
  });

  const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, provider);

  const [symbol, decimals] = await Promise.all([
    tokenContract.symbol(),
    tokenContract.decimals(),
  ]);

  const tokenInfo: Token = {
    currency: symbol,
    decimals: Number(decimals), // ethers v6 returns bigint for numbers, convert to number
  };

  // Cache the result
  tokenCache[cacheKey] = tokenInfo;
  return tokenInfo;
};

/**
 * Gets token information either from config or on-chain
 */
const getToken = async (
  config: ChainConfig,
  data: RawPaymentData
): Promise<Token> => {
  // If no token address, return the native token info
  if (!data.tokenAddress) return config;

  const normalizedTokenAddress = data.tokenAddress.toLowerCase();

  // Try to find in config first
  const configToken = config.erc20Tokens.find(
    (t) => t.contractAddress.toLowerCase() === normalizedTokenAddress
  );

  if (configToken) return configToken;

  // If not in config, try to fetch on-chain
  const onChainToken = await fetchTokenInfoOnChain(config, data.tokenAddress);

  return onChainToken;
};

const calculateStatus = (
  totalAmount: bigint,
  receivedAmount: bigint,
  transactions: Transaction[],
  currentBlock?: number
): TransactionStatus => {
  if (transactions.length === 0) return 'waiting';
  if (receivedAmount < totalAmount) return 'partial';
  if (currentBlock === undefined) return 'received';

  const allConfirmed = transactions.every(
    (tx) => currentBlock - tx.block >= CONFIRMATION_THRESHOLD
  );
  return allConfirmed ? 'confirmed' : 'confirming';
};

const transformPaymentData = async (
  config: ChainConfig,
  data: RawPaymentData,
  currentBlock?: number
): Promise<PaymentData> => {
  const token = await getToken(config, data);
  const transactions = data.transactions || [];
  const totalAmount = BigInt(data.amount) || 0n;
  const receivedAmount = transactions.reduce(
    (sum: bigint, tx: Transaction) => sum + BigInt(tx.amount),
    0n
  );
  const remainingAmount =
    totalAmount > receivedAmount ? totalAmount - receivedAmount : 0n;

  const status = calculateStatus(
    totalAmount,
    receivedAmount,
    transactions,
    currentBlock
  );

  // Transform amounts to human-readable format
  const formattedTransactions = transactions.map((tx) => ({
    ...tx,
    amount: fromBaseUnits(tx.amount, token.decimals),
  }));

  return {
    contractAddress: data.contractAddress,
    currency: token.currency,
    totalAmount: fromBaseUnits(data.amount, token.decimals),
    receivedAmount: fromBaseUnits(receivedAmount.toString(), token.decimals),
    remainingAmount: fromBaseUnits(remainingAmount.toString(), token.decimals),
    referenceCode: data.reference_id || ``,
    status,
    transactions: formattedTransactions,
  };
};

export const usePaymentData = (id: string, currentBlock?: number) => {
  const [paymentData, setPaymentData] = useState<PaymentData | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState<boolean>(false);

  const fetchPaymentData = useCallback(async () => {
    if (!id) return;

    setIsLoading(true);
    setError(null);
    setNotFound(false);

    try {
      const response = await fetch(
        `${API_CONFIG.baseUrl}/public/channels/${id}`,
        {
          mode: 'cors',
          headers: { 'Content-Type': 'application/json' },
        }
      );

      if (!response.ok) {
        if (response.status === 404) {
          setNotFound(true);
          return;
        }
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data: RawPaymentData = await response.json();
      const config = getChainConfigOrThrow(data.chainId);
      const transformedData = await transformPaymentData(
        config,
        data,
        currentBlock
      );
      setPaymentData(transformedData);
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to load payment data';
      setError(errorMessage);
      console.error('Error fetching payment data:', err);
    } finally {
      setIsLoading(false);
    }
  }, [id, currentBlock]);

  // Memoize the return object to prevent unnecessary re-renders
  return useMemo(
    () => ({
      paymentData,
      isLoading,
      error,
      notFound,
      refetch: fetchPaymentData,
    }),
    [paymentData, isLoading, error, notFound, fetchPaymentData]
  );
};
