import { Metadata } from 'next';
import DocContent from '@/components/docs/doc-content';

export const metadata: Metadata = {
  title: 'zkpay - Developer Documentation',
  description: 'Technical documentation for integrating with zkpay\'s decentralized cryptocurrency payment infrastructure using our API endpoints or TypeScript SDK.',
};

export default function Documentation() {
  return (
    <main className="bg-white">
      {/* Hero section */}
      <div className="bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800">
        <div className="max-w-7xl mx-auto px-4 py-24 sm:px-6 lg:px-8">
          <h1 className="text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-6xl">
            Developer Documentation
          </h1>
          <p className="mt-6 text-xl text-indigo-100 max-w-3xl leading-relaxed">
            Integrate zkpay's permissionless blockchain payment infrastructure into your applications
          </p>
        </div>
      </div>

      <DocContent />
    </main>
  );
}