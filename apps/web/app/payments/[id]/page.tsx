import { Metadata } from 'next';
import PaymentPageClient from '@/components/payments/PaymentPage';
import { Suspense } from 'react';
import LoadingState from '@/components/payments/LoadingState';

export const metadata: Metadata = {
  title: 'zkpay - Decentralized Crypto Payment Infrastructure',
  description: 'Complete your cryptocurrency payment securely',
};

export default async function PaymentPage({ params }: { params: { id: string } }) {
  // Explicitly await `params` to satisfy Next.js
  const resolvedParams = await Promise.resolve(params);
  const paymentId = resolvedParams.id;

  return (
    <Suspense fallback={<LoadingState />}>
      <PaymentPageClient id={paymentId} />
    </Suspense>
  );
}