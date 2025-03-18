'use client';

import { motion } from 'framer-motion';
import { QuestionMarkCircleIcon } from '@heroicons/react/24/outline';
import Link from 'next/link';

type PaymentNotFoundProps = {
  paymentId?: string;
};

export default function PaymentNotFound({ paymentId }: PaymentNotFoundProps) {
  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-50 to-gray-100 py-12 px-4 sm:px-6 lg:px-8 flex items-center justify-center">
      <div className="max-w-md w-full">
        <motion.div
          className="text-center mb-8"
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          <h1 className="text-3xl font-extrabold text-gray-900">Payment Not Found</h1>
          <p className="mt-2 text-gray-600">
            We were unable to locate the payment you are looking for
          </p>
        </motion.div>

        <motion.div
          className="bg-white rounded-2xl shadow-xl overflow-hidden p-8"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.2 }}
        >
          <div className="flex flex-col items-center justify-center text-center">
            <QuestionMarkCircleIcon className="w-24 h-24 text-gray-300 mb-6" />

            <h2 className="text-xl font-bold text-gray-800 mb-3">This payment link is invalid</h2>

            {paymentId && (
              <p className="text-gray-500 mb-4">
                Payment ID: <span className="font-mono text-sm bg-gray-100 px-2 py-1 rounded">{paymentId}</span>
              </p>
            )}

            <p className="text-gray-600 mb-8">
              The payment you are trying to access may have been canceled or does not exist.
              If you believe this is an error, please contact our support team.
            </p>

            <div className="flex flex-col sm:flex-row space-y-3 sm:space-y-0 sm:space-x-4">
              <Link
                href="/"
                className="inline-flex items-center justify-center px-5 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-white bg-indigo-600 hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500"
              >
                Return to Homepage
              </Link>

              <a
                href="#"
                className="inline-flex items-center justify-center px-5 py-2 border border-gray-300 text-sm font-medium rounded-md text-gray-700 bg-white hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500"
              >
                Contact Support
              </a>
            </div>
          </div>
        </motion.div>

        <motion.div
          className="mt-8 text-center text-sm text-gray-500"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.5, delay: 0.4 }}
        >
          <p>Need to make a new payment? <a href="#" className="text-indigo-600 hover:text-indigo-500">Start here</a></p>
        </motion.div>
      </div>
    </div>
  );
}