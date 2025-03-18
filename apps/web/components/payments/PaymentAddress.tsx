import { useState, useEffect } from 'react';
import { CopyToClipboard } from 'react-copy-to-clipboard';
import { motion, AnimatePresence } from 'framer-motion';

type PaymentAddressProps = {
  address: string;
};

export default function PaymentAddress({ address }: PaymentAddressProps) {
  const [copied, setCopied] = useState(false);
  const [isMobile, setIsMobile] = useState(false);

  // Check screen size to determine if we should truncate
  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth < 640);
    };

    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  const handleCopy = () => {
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Format address for display (full on desktop, truncated on mobile)
  const displayAddress = isMobile
    ? `${address.substring(0, 12)}...${address.substring(address.length - 8)}`
    : address;

  return (
    <div className="mb-6">
      <label className="block text-sm font-medium text-gray-700 mb-2">
        Address <span className="text-gray-400 text-xs">(click to copy)</span>
      </label>
      <div className="relative">
        <CopyToClipboard text={address} onCopy={handleCopy}>
          <div className="cursor-pointer group">
            <input
              type="text"
              readOnly
              value={displayAddress}
              className="block w-full py-3 px-4 border border-gray-300 rounded-md bg-gray-50 focus:ring-indigo-500 focus:border-indigo-500 sm:text-sm font-mono cursor-pointer group-hover:bg-gray-100 transition-colors"
              onClick={(e) => e.preventDefault()}
            />
          </div>
        </CopyToClipboard>
      </div>
      <AnimatePresence>
        {copied && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="text-sm text-green-600 mt-1"
          >
            Full address copied to clipboard!
          </motion.div>
        )}
      </AnimatePresence>
      {isMobile && (
        <div className="mt-1 text-xs text-gray-500">
          Note: Address is truncated for display. The full address will be copied.
        </div>
      )}
    </div>
  );
}