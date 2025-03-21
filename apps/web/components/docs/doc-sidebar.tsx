'use client'

function classNames(...classes: string[]) {
  return classes.filter(Boolean).join(' ');
}

interface DocSidebarProps {
  activeSection: string;
  setActiveSection: (section: string) => void;
}

export default function DocSidebar({ activeSection, setActiveSection }: DocSidebarProps) {
  return (
    <nav className="sticky top-6 space-y-1 text-sm">
      <h3 className="font-medium text-gray-900 mb-3 text-base">Getting Started</h3>
      <button
        onClick={() => setActiveSection('initialization')}
        className={classNames(
          activeSection === 'initialization'
            ? 'bg-indigo-50 text-indigo-700 border-l-4 border-indigo-500'
            : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50',
          'group w-full flex items-center pl-3 pr-2 py-2 font-medium rounded-r-md'
        )}
      >
        Initialization & Setup
      </button>
      <button
        onClick={() => setActiveSection('checkStatus')}
        className={classNames(
          activeSection === 'checkStatus'
            ? 'bg-indigo-50 text-indigo-700 border-l-4 border-indigo-500'
            : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50',
          'group w-full flex items-center pl-3 pr-2 py-2 font-medium rounded-r-md'
        )}
      >
        Checking Payment Status
      </button>
      <button
        onClick={() => setActiveSection('webhook')}
        className={classNames(
          activeSection === 'webhook'
            ? 'bg-indigo-50 text-indigo-700 border-l-4 border-indigo-500'
            : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50',
          'group w-full flex items-center pl-3 pr-2 py-2 font-medium rounded-r-md'
        )}
      >
        Webhook Integration
      </button>

      <h3 className="font-medium text-gray-900 mt-8 mb-3 text-base">Resources</h3>
      <a
        href="https://github.com/zkpaycc"
        target="_blank"
        rel="noopener noreferrer"
        className="text-gray-600 hover:text-gray-900 hover:bg-gray-50 group flex items-center pl-3 pr-2 py-2 font-medium rounded-md"
      >
        GitHub Repository
      </a>
      <a
        href="/faq"
        className="text-gray-600 hover:text-gray-900 hover:bg-gray-50 group flex items-center pl-3 pr-2 py-2 font-medium rounded-md"
      >
        FAQ
      </a>
    </nav>
  );
}