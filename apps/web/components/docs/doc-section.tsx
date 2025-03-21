'use client'

import { useState } from 'react';
import { Tab, TabGroup, TabList } from '@headlessui/react';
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
        <h2 className="text-3xl font-bold text-gray-900">Initialization & Setup</h2>
        <p>
          To get started with zkpay, you will need to create a payment channel that defines the transaction parameters.
          No account creation or API keys are required—simply specify your merchant address and payment details.
        </p>

        <div className="mt-8">
          <Tab.Group>
            <Tab.List className="flex space-x-1 rounded-xl bg-indigo-50 p-1">
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full rounded-lg py-2.5 text-sm font-medium leading-5',
                    'ring-white ring-opacity-60 ring-offset-2 ring-offset-indigo-400 focus:outline-none',
                    selected
                      ? 'bg-white shadow text-indigo-700'
                      : 'text-gray-600 hover:bg-white/[0.12] hover:text-indigo-600'
                  )
                }
              >
                curl
              </Tab>
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full rounded-lg py-2.5 text-sm font-medium leading-5',
                    'ring-white ring-opacity-60 ring-offset-2 ring-offset-indigo-400 focus:outline-none',
                    selected
                      ? 'bg-white shadow text-indigo-700'
                      : 'text-gray-600 hover:bg-white/[0.12] hover:text-indigo-600'
                  )
                }
              >
                TypeScript
              </Tab>
            </Tab.List>
            <Tab.Panels className="mt-2 relative">
              <Tab.Panel className="rounded-xl bg-gray-900 p-3">
                <div className="absolute top-4 right-4 z-10">
                  <button
                    onClick={() => copyToClipboard(codeExamples.initialization.curl, 'initialization-curl')}
                    className="text-gray-400 hover:text-white p-1"
                    aria-label="Copy to clipboard"
                  >
                    {copied === 'initialization-curl' ? (
                      <CheckIcon className="h-5 w-5 text-green-500" />
                    ) : (
                      <ClipboardIcon className="h-5 w-5" />
                    )}
                  </button>
                </div>
                <CodeBlock
                  text={codeExamples.initialization.curl}
                  language="bash"
                  showLineNumbers={false}
                  theme={atomOneDark}
                />
              </Tab.Panel>
              <Tab.Panel className="rounded-xl bg-gray-900 p-3">
                <div className="absolute top-4 right-4 z-10">
                  <button
                    onClick={() => copyToClipboard(codeExamples.initialization.typescript, 'initialization-ts')}
                    className="text-gray-400 hover:text-white p-1"
                    aria-label="Copy to clipboard"
                  >
                    {copied === 'initialization-ts' ? (
                      <CheckIcon className="h-5 w-5 text-green-500" />
                    ) : (
                      <ClipboardIcon className="h-5 w-5" />
                    )}
                  </button>
                </div>
                <CodeBlock
                  text={codeExamples.initialization.typescript}
                  language="typescript"
                  showLineNumbers={false}
                  theme={atomOneDark}
                />
              </Tab.Panel>
            </Tab.Panels>
          </Tab.Group>
        </div>

        <h3 className="text-xl font-semibold text-gray-900 mt-8">Response</h3>
        <p>
          After creating a payment channel, you will receive a response containing the id and payment URL:
        </p>

        <div className="bg-gray-900 rounded-xl p-3 mt-4">
          <CodeBlock
            text={`{
  "id": "11145hV4uG2macsFfi4y5Yi98Zqo6inEmoX9ZiHnHg",
  "url": "https://zkpay.cc/payments/11145hV4uG2macsFfi4y5Yi98Zqo6inEmoX9ZiHnHg",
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
        <h2 className="text-3xl font-bold text-gray-900">Checking Payment Status</h2>
        <p>
          You can query the status of a payment channel at any time to determine if it has been completed or still pending. This allows you to update your application's state accordingly.
        </p>

        <div className="mt-8">
          <Tab.Group>
            <Tab.List className="flex space-x-1 rounded-xl bg-indigo-50 p-1">
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full rounded-lg py-2.5 text-sm font-medium leading-5',
                    'ring-white ring-opacity-60 ring-offset-2 ring-offset-indigo-400 focus:outline-none',
                    selected
                      ? 'bg-white shadow text-indigo-700'
                      : 'text-gray-600 hover:bg-white/[0.12] hover:text-indigo-600'
                  )
                }
              >
                curl
              </Tab>
              <Tab
                className={({ selected }) =>
                  classNames(
                    'w-full rounded-lg py-2.5 text-sm font-medium leading-5',
                    'ring-white ring-opacity-60 ring-offset-2 ring-offset-indigo-400 focus:outline-none',
                    selected
                      ? 'bg-white shadow text-indigo-700'
                      : 'text-gray-600 hover:bg-white/[0.12] hover:text-indigo-600'
                  )
                }
              >
                TypeScript
              </Tab>
            </Tab.List>
            <Tab.Panels className="mt-2 relative">
              <Tab.Panel className="rounded-xl bg-gray-900 p-3">
                <div className="absolute top-4 right-4 z-10">
                  <button
                    onClick={() => copyToClipboard(codeExamples.checkStatus.curl, 'status-curl')}
                    className="text-gray-400 hover:text-white p-1"
                    aria-label="Copy to clipboard"
                  >
                    {copied === 'status-curl' ? (
                      <CheckIcon className="h-5 w-5 text-green-500" />
                    ) : (
                      <ClipboardIcon className="h-5 w-5" />
                    )}
                  </button>
                </div>
                <CodeBlock
                  text={codeExamples.checkStatus.curl}
                  language="bash"
                  showLineNumbers={false}
                  theme={atomOneDark}
                />
              </Tab.Panel>
              <Tab.Panel className="rounded-xl bg-gray-900 p-3">
                <div className="absolute top-4 right-4 z-10">
                  <button
                    onClick={() => copyToClipboard(codeExamples.checkStatus.typescript, 'status-ts')}
                    className="text-gray-400 hover:text-white p-1"
                    aria-label="Copy to clipboard"
                  >
                    {copied === 'status-ts' ? (
                      <CheckIcon className="h-5 w-5 text-green-500" />
                    ) : (
                      <ClipboardIcon className="h-5 w-5" />
                    )}
                  </button>
                </div>
                <CodeBlock
                  text={codeExamples.checkStatus.typescript}
                  language="typescript"
                  showLineNumbers={false}
                  theme={atomOneDark}
                />
              </Tab.Panel>
            </Tab.Panels>
          </Tab.Group>
        </div>

        <h3 className="text-xl font-semibold text-gray-900 mt-8">Response</h3>
        <p>
          The status endpoint returns the current state of the payment channel:
        </p>

        <div className="bg-gray-900 rounded-xl p-3 mt-4">
          <CodeBlock
            text={`{
    "id": "11145hV4uG2macsFfi4y5Yi98Zqo6inEmoX9ZiHnHg",
    "chainId": 1,
    "targetAddress": "0x2b8e0c111c4d661b1a1f7614016f969df80bc945",
    "amount": "1000000",
    "referenceId": "ORDER#123456",
    "customerEmail": "customer@example.com",
    "transactions": []
}`}
            language="json"
            showLineNumbers={false}
            theme={atomOneDark}
          />
        </div>

        <div className="bg-blue-50 border-l-4 border-blue-500 p-4 mt-8">
          <div className="flex">
            <div className="ml-3">
              <h3 className="text-sm font-medium text-blue-800">Note</h3>
              <div className="text-sm text-blue-700">
                <p>
                  Payment status can be one of the following:
                </p>
                <ul className="list-disc list-inside mt-2">
                  <li><strong>pending</strong>: The payment channel is active but not yet completed</li>
                  <li><strong>partial</strong>: The payment channel received a partial amount that does not fully cover the initial requested amount</li>
                  <li><strong>completed</strong>: The payment has been successfully processed</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      </>
    );
  }

  if (activeSection === 'webhook') {
    return (
      <>
        <h2 className="text-3xl font-bold text-gray-900">Webhook Integration</h2>
        <p>
          Webhooks allow your application to receive real-time notifications about payment events.
          This is more efficient than polling the status endpoint and ensures you don't miss any updates.
        </p>

        <div className="mt-8">
          <div className="absolute top-4 right-4 z-10">
            <button
              onClick={() => copyToClipboard(codeExamples.webhook.typescript, 'webhook-ts')}
              className="text-gray-400 hover:text-white p-1"
              aria-label="Copy to clipboard"
            >
              {copied === 'webhook-ts' ? (
                <CheckIcon className="h-5 w-5 text-green-500" />
              ) : (
                <ClipboardIcon className="h-5 w-5" />
              )}
            </button>
          </div>
          <CodeBlock
            text={codeExamples.webhook.typescript}
            language="typescript"
            showLineNumbers={false}
            theme={atomOneDark}
          />
        </div>

        <h3 className="text-xl font-semibold text-gray-900 mt-8">Webhook Event Types</h3>
        <p>
          zkpay can send the following event types to your webhook endpoint:
        </p>

        <div className="mt-4 overflow-hidden shadow ring-1 ring-black ring-opacity-5 sm:rounded-lg">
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
                <td className="px-3 py-4 text-sm text-gray-500">Fired when there is a new incomming transaction but not fully covered your requested amount</td>
              </tr>
              <tr>
                <td className="whitespace-nowrap py-4 pl-4 pr-3 text-sm font-medium text-gray-900 sm:pl-6">completed</td>
                <td className="px-3 py-4 text-sm text-gray-500">Fired when a payment is successfully completed</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="bg-yellow-50 border-l-4 border-yellow-400 p-4 mt-8">
          <div className="flex">
            <div className="ml-3">
              <h3 className="text-sm font-medium text-yellow-800">Important Security Note</h3>
              <div className="text-sm text-yellow-700">
                <p>
                  Always verify webhook signatures to confirm that requests are originating from zkpay. The signature can be found in the
                  <code className="font-mono bg-yellow-100 px-1 rounded">zkpay-signature</code> header of each webhook request.
                </p>
                <br />
                <p>
                  For added security, we recommend not solely trusting our content. The payment address is a genuine on-chain address, which can be publicly verified using any blockchain explorer's APIs.
                </p>
              </div>
            </div>
          </div>
        </div>
      </>
    );
  }

  return null;
}