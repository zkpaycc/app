import React from 'react';
import QRCode from 'react-qr-code';

type QRCodeDisplayProps = {
  address: string;
  amount: string;
  tokenAddress?: string;
};

const QRCodeDisplay: React.FC<QRCodeDisplayProps> = ({
  address,
  amount,
  tokenAddress,
}) => {
  const code = tokenAddress
    ? `ethereum:${address}/transfer?address=${tokenAddress}&uint256=${amount}`
    : `ethereum:${address}?value=${amount}`;

  return (
    <div className="flex justify-center mb-6">
      <div className="p-3 bg-white border border-gray-200 rounded-lg">
        <QRCode
          value={code}
          size={180}
          bgColor="#FFFFFF"
          fgColor="#000000"
          level="H"
        />
      </div>
    </div>
  );
};

export default React.memo(QRCodeDisplay);