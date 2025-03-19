'use client';

import { useEffect, useState } from 'react';
import { decode, ChainConfig, getChainConfigOrThrow, Contract } from '@zkpay/core';
import { API_CONFIG } from '@/app/config';
import { usePaymentAddress, useLatestBlock, usePaymentData } from '@/hooks';
import PaymentContainer from './PaymentContainer';
import LoadingState from './LoadingState';
import PaymentNotFound from './PaymentNotFound';
import ErrorDisplay from './ErrorDisplay';

interface PaymentPageProps {
  id: string;
}

interface PaymentState {
  config: ChainConfig | null;
  contract: Contract | null;
}

const initializePaymentState = (id: string): PaymentState => {
  try {
    const contract = decode(id);
    const config = getChainConfigOrThrow(contract.chainId);
    return { config, contract };
  } catch (error) {
    console.error('Failed to initialize payment state:', error);
    return { config: null, contract: null };
  }
};

export default function PaymentPage({ id }: PaymentPageProps) {
  const [state, setState] = useState<PaymentState>(() => initializePaymentState(id));

  useEffect(() => {
    const newState = initializePaymentState(id);
    setState(newState);
  }, [id]);

  const { address, loading: isLoadingAddress } = usePaymentAddress(state.config, state.contract);
  const { currentBlock } = useLatestBlock(state.config?.wsRPC);
  const {
    paymentData,
    isLoading,
    error,
    notFound,
    refetch,
  } = usePaymentData(id, currentBlock);

  // Setup polling effect
  useEffect(() => {
    if (!state.config) return;

    refetch();
    const intervalId = setInterval(refetch, API_CONFIG.pollingInterval);
    return () => clearInterval(intervalId);
  }, [state.config, refetch]);

  // Loading states
  if (isLoadingAddress || (isLoading && !paymentData)) {
    return <LoadingState />;
  }

  // Error states
  if (!state.config || notFound) {
    return <PaymentNotFound paymentId={id} />;
  }

  if (error) {
    return <ErrorDisplay message={error} />;
  }

  if (!paymentData || !address) {
    return <ErrorDisplay message="Payment information not available" />;
  }

  return (
    <PaymentContainer
      paymentData={paymentData}
      address={address}
      config={state.config}
      currentBlock={currentBlock}
    />
  );
}