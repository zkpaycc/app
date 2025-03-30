'use client';

import { useState } from 'react';
import DocSection from '@/components/docs/doc-section';
import DocSidebar from '@/components/docs/doc-sidebar';

export default function DocContent() {
  const [activeSection, setActiveSection] = useState('initialization');

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Main Content */}
      <div className="max-w-7xl mx-auto px-4 py-12 sm:px-6 lg:px-8">
        <div className="flex flex-col md:grid md:grid-cols-4 md:gap-6 lg:grid-cols-12">
          <div className="md:col-span-1 lg:col-span-3 mb-8 md:mb-0">
            <DocSidebar activeSection={activeSection} setActiveSection={setActiveSection} />
          </div>
          <div className="md:col-span-3 lg:col-span-9">
            <div className="prose prose-lg max-w-none text-gray-700">
              <DocSection activeSection={activeSection} />
            </div>
            {/* Support Section */}
            <div className="mt-12 p-6 bg-white shadow-md rounded-lg">
              <h2 className="text-2xl font-semibold text-gray-900">Need Help?</h2>
              <p className="mt-2 text-gray-600">
                Our team is available to assist with technical integration questions, even though zkpay operates without accounts.
              </p>
              <div className="mt-4 flex flex-col sm:flex-row gap-4">
                <a
                  href="https://github.com/zkpaycc"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center px-4 py-2 bg-indigo-600 text-white rounded-lg shadow hover:bg-indigo-700 transition-colors duration-200"
                >
                  GitHub
                </a>
                <a
                  href="https://discord.gg/zkpay"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center px-4 py-2 bg-white text-indigo-700 border border-indigo-300 rounded-lg shadow hover:bg-indigo-50 transition-colors duration-200"
                >
                  Discord
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="bg-gray-100 py-6">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 text-center text-gray-600">
          © 2025 zkpay. All rights reserved.
        </div>
      </footer>
    </div>
  );
}