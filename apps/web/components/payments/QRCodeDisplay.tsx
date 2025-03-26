import React from 'react';
import QRCode from 'react-qr-code';

type QRCodeDisplayProps = {
  chainId: number;
  address: string;
  amount: string;
  tokenAddress?: string;
};

const QRCodeDisplay: React.FC<QRCodeDisplayProps> = ({
  chainId,
  address,
  amount,
  tokenAddress,
}) => {
  const code = tokenAddress
    ? `ethereum:${tokenAddress}@${chainId}/transfer?address=${address}&uint256=${amount}`
    : `ethereum:${address}@${chainId}?value=${amount}`;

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