'use client';

import { motion } from 'framer-motion';

export default function LoadingState() {
  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-50 to-gray-100 py-12 px-4 sm:px-6 lg:px-8 flex items-center justify-center">
      <div className="max-w-md w-full">
        <div className="text-center mb-8">
          <h1 className="text-3xl font-extrabold text-gray-900">Loading Payment</h1>
          <p className="mt-2 text-gray-600">
            Please wait while we retrieve your payment details
          </p>
        </div>
        
        <div className="bg-white rounded-2xl shadow-xl overflow-hidden p-8">
          <div className="flex flex-col items-center justify-center">
            <motion.div
              className="w-16 h-16 border-4 border-indigo-500 border-t-transparent rounded-full"
              animate={{ rotate: 360 }}
              transition={{ duration: 1, repeat: Infinity, ease: "linear" }}
            />
            <p className="mt-4 text-gray-500">Loading payment information...</p>
          </div>
        </div>
      </div>
    </div>
  );
}