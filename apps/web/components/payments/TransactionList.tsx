import { motion } from 'framer-motion';
import { ArrowTopRightOnSquareIcon } from '@heroicons/react/24/outline';
import { Transaction } from './types';
import { ChainConfig } from '@zkpay/core';

type TransactionListProps = {
  config: ChainConfig;
  transactions: Transaction[];
  currency: string;
  currentBlock?: number;
};

const getTransactionStatus = (currentBlock: number | undefined, txBlock: number) => {
  if (currentBlock === undefined) {
    return {
      label: 'Unknown',
      color: 'bg-gray-400',
    };
  }

  const confirmations = currentBlock - txBlock;
  const isConfirmed = confirmations >= 6;

  return {
    label: isConfirmed ? `Confirmed (${confirmations})` : 'Pending',
    color: isConfirmed ? 'bg-green-500' : 'bg-yellow-500 animate-pulse',
  };
};

export default function TransactionList({ config, transactions, currency, currentBlock }: TransactionListProps) {
  if (transactions.length === 0) {
    return null;
  }

  return (
    <div className="mb-6">
      <h3 className="text-sm font-medium text-gray-700 mb-3">
        Transaction{transactions.length > 1 ? 's' : ''}
      </h3>

      <div className="space-y-3">
        {transactions.map((tx) => {
          const { label, color } = getTransactionStatus(currentBlock, tx.block);

          return (
            <motion.div
              key={tx.hash}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
              className="bg-gray-50 rounded-lg p-3 border border-gray-200"
            >
              <div className="flex justify-between items-start">
                <div className="flex-1 min-w-0">
                  <a
                    href={`${config.explorerURL}/tx/${tx.hash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center text-sm text-indigo-600 hover:text-indigo-800 transition-colors duration-200 mb-1"
                  >
                    <span className="font-mono truncate">
                      {`${tx.hash.substring(0, 10)}...${tx.hash.substring(tx.hash.length - 6)}`}
                    </span>
                    <ArrowTopRightOnSquareIcon className="ml-2 h-4 w-4" />
                  </a>
                  <div className="text-xs text-gray-500">
                    {new Date(tx.timestamp).toLocaleString()}
                  </div>
                </div>
                <div className="text-right">
                  <div className="font-medium text-gray-900">
                    {tx.amount} {currency}
                  </div>
                  <div className="flex items-center justify-end mt-1">
                    <div className={`h-2 w-2 rounded-full mr-1 ${color}`}></div>
                    <span className="text-xs text-gray-500">{label}</span>
                  </div>
                </div>
              </div>
            </motion.div>
          );
        })}
      </div>
    </div>
  );
}