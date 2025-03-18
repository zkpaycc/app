import QRCode from 'react-qr-code';
import { PaymentData } from './types';

type QRCodeDisplayProps = {
  paymentData: PaymentData;
};

export default function QRCodeDisplay({ paymentData }: QRCodeDisplayProps) {
  const amount = paymentData.status === 'partial'
    ? paymentData.remainingAmount
    : paymentData.totalAmount;

  return (
    <div className="flex justify-center mb-6">
      <div className="p-3 bg-white border border-gray-200 rounded-lg">
        <QRCode
          value={`ethereum:${paymentData.contractAddress}?value=${amount}&gas=21000`}
          size={180}
          bgColor="#FFFFFF"
          fgColor="#000000"
          level="H"
        />
      </div>
    </div>
  );
}