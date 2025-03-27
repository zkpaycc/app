import { useState, useCallback, useMemo, useEffect } from 'react';
import {
  PaymentData,
  Token,
  TransactionDisplayStatus,
  OnChainTransactionStatus,
} from '../components/payments/types';
import { API_CONFIG } from '@/app/config';
import {
  fromBaseUnits,
  getChainConfigOrThrow,
  ChainConfig,
  ChannelPaymentStatus,
  Transaction,
  constructContract,
} from '@zkpay/core';

// ERC20 ABI - minimal interface for fetching token details
const ERC20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

interface RawPaymentData {
  chainId: number;
  contractAddress: string;
  targetAddress: string;
  tokenAddress?: string;
  amount: string;
  status: ChannelPaymentStatus;
  referenceId: string;
  transactions?: Transaction[];
}

const CONFIRMATION_THRESHOLD = 6;

// Cache for on-chain token data to avoid repeated calls
const tokenCache: Record<string, Token> = {};

const fetchTokenInfoOnChain = async (
  chainId: number,
  tokenAddress: string
): Promise<Token> => {
  // Check cache first
  const cacheKey = `${chainId}-${tokenAddress.toLowerCase()}`;
  if (tokenCache[cacheKey]) {
    return tokenCache[cacheKey];
  }

  const tokenContract = constructContract(chainId, tokenAddress, ERC20_ABI);

  const [symbol, decimals] = await Promise.all([
    tokenContract.symbol(),
    tokenContract.decimals(),
  ]);

  const tokenInfo: Token = {
    currency: symbol,
    decimals: Number(decimals), // ethers v6 returns bigint for numbers, convert to number
    address: tokenAddress,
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
  try {
    return await fetchTokenInfoOnChain(config.chainId, data.tokenAddress);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (_) {
    throw new Error(`Requested token ${data.tokenAddress} is invalid!`);
  }
};

const computeDisplayingStatus = (
  status: ChannelPaymentStatus,
  transactions: Transaction[],
  currentBlock?: number
): TransactionDisplayStatus => {
  if (status != ChannelPaymentStatus.Received || currentBlock === undefined)
    return status;

  const allConfirmed = transactions.every(
    (tx) => currentBlock - tx.block >= CONFIRMATION_THRESHOLD
  );
  return allConfirmed
    ? OnChainTransactionStatus.Confirmed
    : OnChainTransactionStatus.Confirming;
};

const transformPaymentData = async (
  config: ChainConfig,
  data: RawPaymentData,
  currentBlock?: number
): Promise<PaymentData> => {
  const token = await getToken(config, data);
  const transactions =
    data.transactions?.filter(
      (t) =>
        t.to == data.contractAddress && // only care about incomming transactions
        t.token.address == token.address // NOTE: do not use === as null === undefined > false
    ) || [];
  const totalAmount = BigInt(data.amount) || 0n;
  const receivedAmount = transactions.reduce(
    (sum: bigint, tx: Transaction) => sum + BigInt(tx.amount),
    0n
  );
  const remainingAmount =
    totalAmount > receivedAmount ? totalAmount - receivedAmount : 0n;

  const status = computeDisplayingStatus(
    data.status,
    transactions,
    currentBlock
  );

  // Transform amounts to human-readable format
  const formattedTransactions = transactions.map((tx) => ({
    ...tx,
    amount: fromBaseUnits(tx.amount, token.decimals),
  }));

  return {
    token: token,
    amount: data.amount,
    readableAmount: fromBaseUnits(data.amount, token.decimals),
    receivedAmount: receivedAmount.toString(),
    readableReceivedAmount: fromBaseUnits(
      receivedAmount.toString(),
      token.decimals
    ),
    remainingAmount: remainingAmount.toString(),
    readableRemainingAmount: fromBaseUnits(
      remainingAmount.toString(),
      token.decimals
    ),
    referenceCode: data.referenceId,
    status,
    transactions: formattedTransactions,
  };
};

export const usePaymentData = (id: string, currentBlock?: number) => {
  const [rawPaymentData, setRawPaymentData] = useState<RawPaymentData | null>(
    null
  );
  const [paymentData, setPaymentData] = useState<PaymentData | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState<boolean>(false);

  // Fetch raw payment data from the API
  const fetchRawPaymentData = useCallback(async () => {
    if (!id) return;

    setIsLoading(true);
    setError(null);
    setNotFound(false);

    try {
      const response = await fetch(
        `${API_CONFIG.baseUrl}/v1/public/channels/${id}`,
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
      setRawPaymentData(data); // Store raw payment data
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to load payment data';
      setError(errorMessage);
      setIsLoading(false);
      console.error('Error fetching payment data:', err);
    }
  }, [id]);

  // Normalize raw payment data based on currentBlock
  const normalizePaymentData = useCallback(() => {
    if (!rawPaymentData) return;

    const config = getChainConfigOrThrow(rawPaymentData.chainId);
    transformPaymentData(config, rawPaymentData, currentBlock)
      .then((data) => {
        setPaymentData(data);
      })
      .catch((error) => {
        setError(error.message);
      })
      .finally(() => {
        setIsLoading(false);
      });
  }, [rawPaymentData, currentBlock]);

  // Polling effect for fetching raw payment data
  useEffect(() => {
    fetchRawPaymentData();

    const intervalId = setInterval(
      fetchRawPaymentData,
      API_CONFIG.pollingInterval
    );
    return () => clearInterval(intervalId);
  }, [fetchRawPaymentData]);

  // Effect to normalize payment data when currentBlock updates
  useEffect(() => {
    normalizePaymentData();
  }, [normalizePaymentData, currentBlock]);

  // Memoize the return object to prevent unnecessary re-renders
  return useMemo(
    () => ({
      paymentData,
      isLoading,
      error,
      notFound,
    }),
    [paymentData, isLoading, error, notFound]
  );
};
