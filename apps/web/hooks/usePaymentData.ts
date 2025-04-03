import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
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
    decimals: Number(decimals),
    address: tokenAddress,
  };

  tokenCache[cacheKey] = tokenInfo;
  return tokenInfo;
};

const getToken = async (
  config: ChainConfig,
  data: RawPaymentData
): Promise<Token> => {
  if (!data.tokenAddress) return config;

  const normalizedTokenAddress = data.tokenAddress.toLowerCase();
  const configToken = config.erc20Tokens.find(
    (t) => t.contractAddress.toLowerCase() === normalizedTokenAddress
  );

  if (configToken) return configToken;

  try {
    return await fetchTokenInfoOnChain(config.chainId, data.tokenAddress);
  } catch {
    throw new Error(`Requested token ${data.tokenAddress} is invalid!`);
  }
};

const computeDisplayingStatus = (
  status: ChannelPaymentStatus,
  transactions: Transaction[],
  currentBlock?: number
): TransactionDisplayStatus => {
  if (status !== ChannelPaymentStatus.Received || currentBlock === undefined)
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

  const formattedTransactions = transactions.map((tx) => ({
    ...tx,
    amount: fromBaseUnits(tx.amount, token.decimals),
  }));

  return {
    token,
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
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState<boolean>(false);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectAttemptsRef = useRef(0);

  const normalizePaymentData = useCallback(async () => {
    if (!rawPaymentData) return;

    try {
      const config = getChainConfigOrThrow(rawPaymentData.chainId);
      const data = await transformPaymentData(
        config,
        rawPaymentData,
        currentBlock
      );
      setPaymentData(data);
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to normalize payment data'
      );
      console.error('Normalization error:', err);
    }
  }, [rawPaymentData, currentBlock]);

  const setupEventSource = useCallback(() => {
    if (!id) return;

    setIsLoading(true);
    setError(null);
    setNotFound(false);

    eventSourceRef.current = new EventSource(
      `${API_CONFIG.baseUrl}/v1/public/channels/${id}/stream`
    );

    eventSourceRef.current.onopen = () => {
      setIsConnected(true);
      reconnectAttemptsRef.current = 0;
      console.log('SSE connection established');
    };

    eventSourceRef.current.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.ping) {
          console.log('SSE ping:', data.ping);
          return;
        }

        const channel = data.channel;
        if (!channel?.chainId) {
          throw new Error('Invalid payment data structure');
        }
        setRawPaymentData(channel);
      } catch (err) {
        console.error('SSE parsing error:', err);
        setError('Failed to parse payment data');
      } finally {
        setIsLoading(false);
      }
    };

    eventSourceRef.current.onerror = (err) => {
      setIsConnected(false);
      console.error('SSE error:', err);

      if (eventSourceRef.current) {
        eventSourceRef.current.close();
      }

      if (err instanceof ErrorEvent) {
        if (err.message.includes('404')) {
          setNotFound(true);
          return;
        }
      }

      // Exponential backoff with max 30s delay
      const delay = Math.min(
        1000 * Math.pow(2, reconnectAttemptsRef.current),
        30000
      );
      reconnectAttemptsRef.current += 1;

      setTimeout(() => {
        if (reconnectAttemptsRef.current < 3) {
          setupEventSource();
        } else {
          setError('Unable to init connection!');
          setIsLoading(false);
        }
      }, delay);
    };
  }, [id]);

  useEffect(() => {
    setupEventSource();

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      reconnectAttemptsRef.current = 0;
    };
  }, [setupEventSource]);

  useEffect(() => {
    normalizePaymentData();
  }, [normalizePaymentData]);

  return useMemo(
    () => ({
      paymentData,
      isLoading,
      error,
      notFound,
      isConnected,
    }),
    [paymentData, isLoading, error, notFound, isConnected]
  );
};
