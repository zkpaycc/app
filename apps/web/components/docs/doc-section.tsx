'use client';

import { useState } from 'react';
import { Tab } from '@headlessui/react';
import { CodeBlock, atomOneDark } from 'react-code-blocks';
import { ClipboardIcon, CheckIcon } from '@heroicons/react/24/outline';
import { codeExamples } from './code-examples';

function classNames(...classes: string[]) {
  return classes.filter(Boolean).join(' ');
}

interface DocSectionProps {
  activeSection: string;
}

export default function DocSection({ activeSection }: DocSectionProps) {
  const [copied, setCopied] = useState<string | null>(null);

  const copyToClipboard = (text: string, section: string) => {
    navigator.clipboard.writeText(text);
    setCopied(section);
    setTimeout(() => setCopied(null), 2000);
  };

  if (activeSection === 'initialization') {
    return (
      <>
        <h2 className="text-3xl font-semibold text-gray-900">Initialization & Setup</h2>
        <p className="mt-2">
          Create a payment channel to accept cryptocurrency payments with zkpay. No account or API keys are needed—just provide your merchant address and payment details.
        </p>
        <p className="mt-2 text-sm text-gray-500">
          Note: The API expects amounts in the smallest unit (e.g., wei or token decimals), while the SDK uses human-readable values (e.g., "100.00" USDC).
        </p>
        <div className="mt-6 transition-opacity duration-300">
          <Tab.Group>
            <Tab.List className="flex space-x-2 bg-gray-100 p-1 rounded-lg">
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full py-2 text-sm font-medium rounded-md transition-colors duration-200',
                    selected ? 'bg-white text-indigo-700 shadow' : 'text-gray-600 hover:bg-gray-200'
                  )
                }
              >
                curl
              </Tab>
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full py-2 text-sm font-medium rounded-md transition-colors duration-200',
                    selected ? 'bg-white text-indigo-700 shadow' : 'text-gray-600 hover:bg-gray-200'
                  )
                }
              >
                TypeScript
              </Tab>
            </Tab.List>
            <Tab.Panels className="mt-4 relative">
              <Tab.Panel className="bg-gray-900 p-4 rounded-lg">
                <button
                  onClick={() => copyToClipboard(codeExamples.initialization.curl, 'init-curl')}
                  className="absolute top-4 right-4 text-gray-400 hover:text-white transition-transform duration-200"
                >
                  {copied === 'init-curl' ? (
                    <CheckIcon className="h-5 w-5 text-green-500" />
                  ) : (
                    <ClipboardIcon className="h-5 w-5" />
                  )}
                </button>
                <CodeBlock
                  text={codeExamples.initialization.curl}
                  language="bash"
                  showLineNumbers={false}
                  theme={atomOneDark}
                  customStyle={{ maxWidth: '100%', overflowX: 'auto' }}
                />
              </Tab.Panel>
              <Tab.Panel className="bg-gray-900 p-4 rounded-lg">
                <button
                  onClick={() => copyToClipboard(codeExamples.initialization.typescript, 'init-ts')}
                  className="absolute top-4 right-4 text-gray-400 hover:text-white transition-transform duration-200"
                >
                  {copied === 'init-ts' ? (
                    <CheckIcon className="h-5 w-5 text-green-500" />
                  ) : (
                    <ClipboardIcon className="h-5 w-5" />
                  )}
                </button>
                <CodeBlock
                  text={codeExamples.initialization.typescript}
                  language="typescript"
                  showLineNumbers={false}
                  theme={atomOneDark}
                  customStyle={{ maxWidth: '100%', overflowX: 'auto' }}
                />
              </Tab.Panel>
            </Tab.Panels>
          </Tab.Group>
        </div>
        <h3 className="text-xl font-medium text-gray-900 mt-6">Response</h3>
        <p className="mt-2">You’ll receive a channel ID and URL to share with customers:</p>
        <div className="mt-4 bg-gray-900 p-4 rounded-lg max-w-full overflow-x-auto">
          <CodeBlock
            text={`{
  "id": "6oyWE4vmosa6kmdP2aGvcnckH8KKQbqatxf5enrhfF8tY1Y",
  "url": "https://zkpay.cc/payments/6oyWE4vmosa6kmdP2aGvcnckH8KKQbqatxf5enrhfF8tY1Y",
}`}
            language="json"
            showLineNumbers={false}
            theme={atomOneDark}
          />
        </div>
      </>
    );
  }

  if (activeSection === 'checkStatus') {
    return (
      <>
        <h2 className="text-3xl font-semibold text-gray-900">Checking Payment Status</h2>
        <p className="mt-2">
          Query a payment channel’s status to track its progress—whether it’s still active, partially paid, or fully received.
        </p>
        <div className="mt-6 transition-opacity duration-300">
          <Tab.Group>
            <Tab.List className="flex space-x-2 bg-gray-100 p-1 rounded-lg">
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full py-2 text-sm font-medium rounded-md transition-colors duration-200',
                    selected ? 'bg-white text-indigo-700 shadow' : 'text-gray-600 hover:bg-gray-200'
                  )
                }
              >
                curl
              </Tab>
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full py-2 text-sm font-medium rounded-md transition-colors duration-200',
                    selected ? 'bg-white text-indigo-700 shadow' : 'text-gray-600 hover:bg-gray-200'
                  )
                }
              >
                TypeScript
              </Tab>
            </Tab.List>
            <Tab.Panels className="mt-4 relative">
              <Tab.Panel className="bg-gray-900 p-4 rounded-lg">
                <button
                  onClick={() => copyToClipboard(codeExamples.checkStatus.curl, 'status-curl')}
                  className="absolute top-4 right-4 text-gray-400 hover:text-white transition-transform duration-200"
                >
                  {copied === 'status-curl' ? (
                    <CheckIcon className="h-5 w-5 text-green-500" />
                  ) : (
                    <ClipboardIcon className="h-5 w-5" />
                  )}
                </button>
                <CodeBlock
                  text={codeExamples.checkStatus.curl}
                  language="bash"
                  showLineNumbers={false}
                  theme={atomOneDark}
                  customStyle={{ maxWidth: '100%', overflowX: 'auto' }}
                />
              </Tab.Panel>
              <Tab.Panel className="bg-gray-900 p-4 rounded-lg">
                <button
                  onClick={() => copyToClipboard(codeExamples.checkStatus.typescript, 'status-ts')}
                  className="absolute top-4 right-4 text-gray-400 hover:text-white transition-transform duration-200"
                >
                  {copied === 'status-ts' ? (
                    <CheckIcon className="h-5 w-5 text-green-500" />
                  ) : (
                    <ClipboardIcon className="h-5 w-5" />
                  )}
                </button>
                <CodeBlock
                  text={codeExamples.checkStatus.typescript}
                  language="typescript"
                  showLineNumbers={false}
                  theme={atomOneDark}
                  customStyle={{ maxWidth: '100%', overflowX: 'auto' }}
                />
              </Tab.Panel>
            </Tab.Panels>
          </Tab.Group>
        </div>
        <h3 className="text-xl font-medium text-gray-900 mt-6">Response</h3>
        <p className="mt-2">The status endpoint returns the current state of the payment channel:</p>
        <div className="mt-4 bg-gray-900 p-4 rounded-lg max-w-full overflow-x-auto">
          <CodeBlock
            text={`{
  "id": "6oyWE4vmosa6kmdP2aGvcnckH8KKQbqatxf5enrhfF8tY1Y",
  "chainId": 11155111,
  "targetAddress": "0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00",
  "amount": "100000000000000",
  "status": "active",
  "referenceId": "ORDER#123456",
  "transactions": []
}`}
            language="json"
            showLineNumbers={false}
            theme={atomOneDark}
          />
        </div>
        <div className="mt-6 p-4 bg-blue-50 border-l-4 border-blue-500 rounded-r-lg">
          <h3 className="text-sm font-medium text-blue-800">Payment Statuses</h3>
          <ul className="mt-2 text-sm text-blue-700 list-disc list-inside">
            <li><strong>active</strong>: Waiting for payment.</li>
            <li><strong>partial</strong>: Partially paid but not yet fully covered.</li>
            <li><strong>received</strong>: Fully paid and completed.</li>
          </ul>
        </div>
      </>
    );
  }

  if (activeSection === 'webhook') {
    return (
      <>
        <h2 className="text-3xl font-semibold text-gray-900">Webhook Integration</h2>
        <p className="mt-2">
          Receive real-time updates about payment events through webhooks—more efficient than polling the status endpoint.
        </p>

        <h3 className="text-xl font-medium text-gray-900 mt-6">Using TypeScript SDK</h3>
        <p className="mt-2">
          If you’re using the zkpay TypeScript SDK, signature verification is built-in:
        </p>
        <div className="mt-4 bg-gray-900 p-4 rounded-lg relative">
          <button
            onClick={() => copyToClipboard(codeExamples.webhook.typescript, 'webhook-ts')}
            className="absolute top-4 right-4 text-gray-400 hover:text-white transition-transform duration-200"
          >
            {copied === 'webhook-ts' ? (
              <CheckIcon className="h-5 w-5 text-green-500" />
            ) : (
              <ClipboardIcon className="h-5 w-5" />
            )}
          </button>
          <CodeBlock
            text={codeExamples.webhook.typescript}
            language="typescript"
            showLineNumbers={false}
            theme={atomOneDark}
            customStyle={{ maxWidth: '100%', overflowX: 'auto' }}
          />
        </div>

        <h3 className="text-xl font-medium text-gray-900 mt-6">Manual Verification (Other Platforms)</h3>
        <p className="mt-2">
          For platforms without the SDK, verify the webhook signature by checking the message signed by the operator address:
        </p>
        <div className="mt-4 p-4 bg-blue-50 border-l-4 border-blue-500 rounded-r-lg">
          <h3 className="text-sm font-medium text-blue-800">Note</h3>
          <p className="mt-2 text-sm text-blue-700">
            Any Ethereum-compatible library (e.g., <code className="bg-blue-100 px-1 rounded">ethers.js</code>, <code className="bg-blue-100 px-1 rounded">viem</code>, <code className="bg-blue-100 px-1 rounded">web3j</code>) can verify this signature using its standard message verification method. Use that if available.
          </p>
        </div>
        <ol className="mt-2 list-decimal list-inside text-gray-700">
          <li>
            Fetch the operator address from <code className="bg-gray-100 px-1 rounded">https://api.zkpay.cc/</code>. Example response:
            <div className="mt-2 bg-gray-900 p-4 rounded-lg max-w-full overflow-x-auto">
              <CodeBlock
                text={`{"version":"0.1.1-c1c12a5a","operator":"0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00"}`}
                language="json"
                showLineNumbers={false}
                theme={atomOneDark}
              />
            </div>
          </li>
          <li>
            Verify the signature. Following is an example in Python with <code className="bg-gray-100 px-1 rounded">eth_account</code>:
            <div className="mt-2 bg-gray-900 p-4 rounded-lg relative">
              <button
                onClick={() => copyToClipboard(codeExamples.webhook.manual, 'webhook-manual')}
                className="absolute top-4 right-4 text-gray-400 hover:text-white transition-transform duration-200"
              >
                {copied === 'webhook-manual' ? (
                  <CheckIcon className="h-5 w-5 text-green-500" />
                ) : (
                  <ClipboardIcon className="h-5 w-5" />
                )}
              </button>
              <CodeBlock
                text={codeExamples.webhook.manual}
                language="python"
                showLineNumbers={false}
                theme={atomOneDark}
                customStyle={{ maxWidth: '100%', overflowX: 'auto' }}
              />
            </div>
          </li>
        </ol>

        <h3 className="text-xl font-medium text-gray-900 mt-6">Webhook Event Types</h3>
        <p className="mt-2">zkpay sends the following events to your webhook endpoint:</p>
        <div className="mt-4 overflow-hidden shadow ring-1 ring-black ring-opacity-5 rounded-lg">
          <table className="min-w-full divide-y divide-gray-300">
            <thead className="bg-gray-50">
              <tr>
                <th scope="col" className="py-3.5 pl-4 pr-3 text-left text-sm font-semibold text-gray-900 sm:pl-6">Event Type</th>
                <th scope="col" className="px-3 py-3.5 text-left text-sm font-semibold text-gray-900">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 bg-white">
              <tr>
                <td className="whitespace-nowrap py-4 pl-4 pr-3 text-sm font-medium text-gray-900 sm:pl-6">partial</td>
                <td className="px-3 py-4 text-sm text-gray-500">A partial payment has been received.</td>
              </tr>
              <tr>
                <td className="whitespace-nowrap py-4 pl-4 pr-3 text-sm font-medium text-gray-900 sm:pl-6">received</td>
                <td className="px-3 py-4 text-sm text-gray-500">The full payment has been received.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="mt-6 p-4 bg-yellow-50 border-l-4 border-yellow-400 rounded-r-lg">
          <h3 className="text-sm font-medium text-yellow-800">Security Note</h3>
          <p className="mt-2 text-sm text-yellow-700">
            Verify webhook signatures using the <code className="bg-yellow-100 px-1 rounded">x-signature</code> header to ensure authenticity. For added trust, verify payments on-chain using a blockchain explorer.
          </p>
        </div>

        <div className="mt-6 p-4 bg-yellow-50 border-l-4 border-yellow-400 rounded-r-lg">
          <h3 className="text-sm font-medium text-yellow-800">Integration Note</h3>
          <p className="mt-2 text-sm text-yellow-700">
            System might send multiple webhook requests for a single payment channel event, handle duplication carefully
          </p>
        </div>
      </>
    );
  }

  return null;
}