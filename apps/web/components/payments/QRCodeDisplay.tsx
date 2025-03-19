import QRCode from 'react-qr-code';

type QRCodeDisplayProps = {
  amount: string;
  address: string;
};

export default function QRCodeDisplay({ amount, address }: QRCodeDisplayProps) {
  return (
    <div className="flex justify-center mb-6">
      <div className="p-3 bg-white border border-gray-200 rounded-lg">
        <QRCode
          value={`ethereum:${address}?value=${amount}`}
          size={180}
          bgColor="#FFFFFF"
          fgColor="#000000"
          level="H"
        />
      </div>
    </div>
  );
}