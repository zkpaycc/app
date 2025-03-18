import { PaymentData } from './types';

type AmountDisplayProps = {
  paymentData: PaymentData;
};

export default function AmountDisplay({ paymentData }: AmountDisplayProps) {
  return (
    <div className="text-center mb-2">
      <div className="text-sm text-gray-500 mt-1">Reference: {paymentData.referenceCode}</div>

      <div className="h-[60px] flex flex-col items-center justify-center">
        <div className="text-3xl font-bold text-indigo-900">
          {paymentData.status === 'partial'
            ? paymentData.remainingAmount
            : paymentData.status === 'waiting'
              ? paymentData.totalAmount
              : paymentData.receivedAmount} {paymentData.currency}
        </div>

        <div className="mt-1">
          {paymentData.status === 'partial' && (
            <div className="text-xs text-gray-500">
              <span className="text-green-600 font-medium">
                {paymentData.receivedAmount} {paymentData.currency}
              </span> of {paymentData.totalAmount} {paymentData.currency} received
            </div>
          )}
        </div>
      </div>
    </div>
  );
}