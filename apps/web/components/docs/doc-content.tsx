'use client'

import { useState } from 'react';
import DocSection from '@/components/docs/doc-section';
import DocSidebar from '@/components/docs/doc-sidebar';

export default function DocContent() {
  const [activeSection, setActiveSection] = useState('initialization');

  return (
    <div className="max-w-7xl mx-auto px-4 py-16 sm:px-6 lg:px-8">
      <div className="lg:grid lg:grid-cols-12 lg:gap-8">
        {/* Sidebar navigation */}
        <div className="lg:col-span-3">
          <DocSidebar activeSection={activeSection} setActiveSection={setActiveSection} />
        </div>

        {/* Main content */}
        <div className="mt-12 lg:mt-0 lg:col-span-9">
          <div className="prose prose-indigo prose-lg text-gray-700 mx-auto lg:max-w-none">
            <DocSection activeSection={activeSection} />

            {/* Support section */}
            <div className="mt-16 p-8 border border-indigo-100 rounded-xl bg-gradient-to-br from-indigo-50 to-blue-50">
              <h2 className="text-2xl font-bold text-indigo-900">Need Additional Help?</h2>
              <p className="mt-4">
                While our platform is designed to be permissionless and account-free, our development team is available to provide technical guidance.
              </p>
              <div className="mt-6 flex flex-col sm:flex-row gap-4">
                <a
                  href="https://github.com/zkpaycc"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center rounded-md border border-transparent bg-indigo-600 px-4 py-2 text-base font-medium text-white shadow-sm hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
                >
                  GitHub Repository
                </a>
                <a
                  href="https://discord.gg/zkpay"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center rounded-md border border-gray-300 bg-white px-4 py-2 text-base font-medium text-indigo-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
                >
                  Join our Discord
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}