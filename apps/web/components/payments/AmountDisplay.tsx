import { PaymentData } from './types';
import { conditionalRender } from '../ui/conditionalRender';

type AmountDisplayProps = {
  paymentData: PaymentData;
};

export default function AmountDisplay({ paymentData }: AmountDisplayProps) {
  const currency = paymentData.token.currency;

  return (
    <div className="text-center mb-2">
      {conditionalRender(
        paymentData.referenceCode,
        <div className="text-sm text-gray-500 mt-1">Reference: {paymentData.referenceCode}</div>
      )}

      <div className="h-[60px] flex flex-col items-center justify-center">
        <div className="text-3xl font-bold text-indigo-900">
          {paymentData.status === 'partial'
            ? paymentData.readableRemainingAmount
            : paymentData.status === 'waiting'
              ? paymentData.readableAmount
              : paymentData.readableReceivedAmount} {currency}
        </div>

        <div className="mt-1">
          {paymentData.status === 'partial' && (
            <div className="text-xs text-gray-500">
              <span className="text-green-600 font-medium">
                {paymentData.readableReceivedAmount} {currency}
              </span> of {paymentData.readableAmount} {currency} received
            </div>
          )}
        </div>
      </div>
    </div>
  );
}