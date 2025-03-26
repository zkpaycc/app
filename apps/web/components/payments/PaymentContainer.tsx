import { ChainConfig } from '@zkpay/core';
import AmountDisplay from './AmountDisplay';
import QRCodeDisplay from './QRCodeDisplay';
import PaymentAddress from './PaymentAddress';
import StatusHeader from './StatusHeader';
import { PaymentData } from './types';
import TransactionList from './TransactionList';
import PaymentSummary from './PaymentSummary';
import { useMemo } from 'react';

type PaymentContainerProps = {
  paymentData: PaymentData;
  address: string;
  config: ChainConfig;
  currentBlock?: number;
};

const calculateProgress = (paymentData: PaymentData): number => {
  return (parseFloat(paymentData.receivedAmount) / parseFloat(paymentData.amount)) * 100;
};

const calculateAskingAmount = (paymentData: PaymentData) => {
  return paymentData.status === 'partial'
    ? paymentData.remainingAmount
    : paymentData.amount;
};

export default function PaymentContainer({
  paymentData,
  address,
  config,
  currentBlock,
}: PaymentContainerProps) {
  const progressPercentage = useMemo(() => {
    return calculateProgress(paymentData);
  }, [paymentData]);

  const askingAmount = useMemo(() => {
    return calculateAskingAmount(paymentData);
  }, [paymentData]);

  const token = paymentData.token;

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
            <QRCodeDisplay chainId={config.chainId} address={address} amount={askingAmount} tokenAddress={token.address} />
            <PaymentAddress address={address} />
            <PaymentSummary paymentData={paymentData} />
            <TransactionList
              config={config}
              transactions={paymentData.transactions}
              currency={token.currency}
              currentBlock={currentBlock}
            />
          </div>
        </div>
        <footer className="mt-6 text-center text-sm text-gray-500">
          <p>
            Having trouble?{' '}
            <a href="/faq" className="text-indigo-600 hover:text-indigo-500">
              FAQs
            </a>
          </p>
        </footer>
      </div>
    </div>
  );
}
