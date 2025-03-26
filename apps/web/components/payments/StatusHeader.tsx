import { motion } from 'framer-motion';
import { TransactionDisplayStatus } from './types';

type StatusHeaderProps = {
  status: TransactionDisplayStatus;
  progressPercentage: number;
};

export const getStatusConfig = (status: TransactionDisplayStatus) => {
  switch (status) {
    case 'active':
      return { color: 'bg-yellow-500', text: 'Waiting for payment' };
    case 'partial':
      return { color: 'bg-blue-400', text: 'Partially paid' };
    case 'received':
      return { color: 'bg-blue-600', text: 'Payment received' };
    case 'confirming':
      return { color: 'bg-purple-500', text: 'Confirming transactions' };
    case 'confirmed':
      return { color: 'bg-green-500', text: 'Payment confirmed' };
    default:
      return { color: 'bg-gray-500', text: 'Unknown status' };
  }
};

export default function StatusHeader({ status, progressPercentage }: StatusHeaderProps) {
  const statusConfig = getStatusConfig(status);

  return (
    <div className="relative">
      <div className={`w-full py-4 px-6 ${statusConfig.color} text-white`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center">
            <div className="h-3 w-3 bg-white rounded-full animate-pulse mr-2"></div>
            <span className="font-medium">{statusConfig.text}</span>
          </div>
        </div>
      </div>

      {/* Progress Bar */}
      <motion.div
        className="h-1 bg-white bg-opacity-30"
        initial={{ width: "0%" }}
        animate={{
          width: status === 'confirmed'
            ? "100%"
            : `${Math.max(20, progressPercentage)}%`
        }}
        transition={{ duration: 0.5 }}
      />
    </div>
  );
}