import { PaymentData } from './types';

type PaymentSummaryProps = {
  paymentData: PaymentData;
};

export default function PaymentSummary({ paymentData }: PaymentSummaryProps) {
  const token = paymentData.token;

  return (
    <div className="border-t border-gray-200 pt-4">
      <div className="space-y-2">
        <div className="flex justify-between items-center text-sm">
          <span className="text-gray-500">Total Amount:</span>
          <span className="font-medium">{paymentData.readableAmount} {token.currency}</span>
        </div>

        <div className="flex justify-between items-center text-sm">
          <span className="text-gray-500">Received:</span>
          <span className={`font-medium ${parseFloat(paymentData.receivedAmount) > 0 ? 'text-green-600' : 'text-gray-700'}`}>
            {paymentData.readableReceivedAmount} {token.currency}
          </span>
        </div>

        {parseFloat(paymentData.remainingAmount) > 0 && (
          <div className="flex justify-between items-center text-sm">
            <span className="text-gray-500">Remaining:</span>
            <span className="font-medium text-indigo-600">{paymentData.readableRemainingAmount} {token.currency}</span>
          </div>
        )}

        <div className="flex justify-between items-center text-sm pt-2 border-t border-gray-100">
          <span className="text-gray-500">Status:</span>
          <span className="font-medium">
            {paymentData.status === 'waiting' && 'Waiting for payment'}
            {paymentData.status === 'partial' && 'Partially paid'}
            {paymentData.status === 'pending' && 'Transaction detected'}
            {paymentData.status === 'received' && 'Payment received'}
            {paymentData.status === 'confirming' && 'Confirming transactions'}
            {paymentData.status === 'confirmed' && 'Payment confirmed'}
          </span>
        </div>

        <div className="flex justify-between items-center text-sm pt-2 border-t border-gray-100"></div>
      </div>
    </div>
  );
}