'use client';

import { useEffect, useState } from 'react';
import { usePaymentData, useLatestBlock } from '../../hooks';
import { PaymentData } from './types';
import StatusHeader from './StatusHeader';
import AmountDisplay from './AmountDisplay';
import QRCodeDisplay from './QRCodeDisplay';
import PaymentAddress from './PaymentAddress';
import TransactionList from './TransactionList';
import PaymentSummary from './PaymentSummary';
import ErrorDisplay from './ErrorDisplay';
import LoadingState from './LoadingState';
import PaymentNotFound from './PaymentNotFound';
import { API_CONFIG } from '@/app/config';
import { decode, ChainConfig, getChainConfigOrThrow } from '@zkpay/core';

interface PaymentPageProps {
  id: string;
}

const calculateProgress = (paymentData: PaymentData): number => {
  return (parseFloat(paymentData.receivedAmount) / parseFloat(paymentData.totalAmount)) * 100;
};

export default function PaymentPage({ id }: PaymentPageProps) {
  const [config, setConfig] = useState<ChainConfig | null>(null);

  useEffect(() => {
    try {
      const { chainId } = decode(id);
      const chainConfig = getChainConfigOrThrow(chainId);
      setConfig(chainConfig);
    } catch (_) { /* empty */ }
  }, [id]);

  const { currentBlock } = useLatestBlock(config?.wsRPC);
  const {
    paymentData,
    isLoading,
    error,
    notFound,
    refetch,
  } = usePaymentData(id, currentBlock);

  useEffect(() => {
    if (config) {
      refetch();
      const pollingInterval = setInterval(refetch, API_CONFIG.pollingInterval);
      return () => clearInterval(pollingInterval);
    }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    return () => { };
  }, [refetch, config]);

  if (!config) {
    return <PaymentNotFound paymentId={id} />;
  }

  if (isLoading && !paymentData) {
    return <LoadingState />;
  }

  if (notFound) {
    return <PaymentNotFound paymentId={id} />;
  }

  if (error) {
    return <ErrorDisplay message={error} />;
  }

  if (!paymentData) {
    return <ErrorDisplay message="Payment information not available" />;
  }

  const progressPercentage = calculateProgress(paymentData);

  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-50 to-gray-100 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-md mx-auto">
        <div className="bg-white rounded-2xl shadow-xl overflow-hidden">
          <StatusHeader
            status={paymentData.status}
            progressPercentage={progressPercentage}
          />
          <div className="p-6 space-y-6">
            <AmountDisplay paymentData={paymentData} />
            <QRCodeDisplay paymentData={paymentData} />
            <PaymentAddress address={paymentData.contractAddress} />
            <PaymentSummary paymentData={paymentData} />
            <TransactionList
              config={config}
              transactions={paymentData.transactions}
              currency={paymentData.currency}
              currentBlock={currentBlock}
            />
          </div>
        </div>
        <footer className="mt-6 text-center text-sm text-gray-500">
          <p>
            Having trouble?{' '}
            <a href="/faq" className="text-indigo-600 hover:text-indigo-500">
              Payment FAQ
            </a>
          </p>
        </footer>
      </div>
    </div>
  );
}