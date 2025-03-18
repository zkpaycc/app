import Container from '../ui/container';
import Button from '../ui/button';
import CodeBlock from './code-block';

const HERO_CODE_EXAMPLE = `// Simple payment integration example
import { createPayment } from '@zkpay/sdk';

const payment = await createPayment({
  amount: '100',
  currency: 'USDC',
  recipient: '0x3F...',
  metadata: {
    orderId: 'ORDER-123',
    customer: 'customer@example.com'
  }
});

// No accounts. No custody. Just code.`;

export default function HeroSection() {
  return (
    <section className="relative overflow-hidden bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800">
      <div className="absolute inset-0 z-0 opacity-20">
        <svg className="h-full w-full" viewBox="0 0 800 800" aria-hidden="true">
          <defs>
            <pattern id="grid" width="60" height="60" patternUnits="userSpaceOnUse">
              <path d="M0 60L60 0" stroke="white" strokeWidth="0.5" fill="none" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
        </svg>
      </div>
      <Container className="relative z-10 py-24 lg:py-32">
        <div className="lg:grid lg:grid-cols-2 lg:gap-12 items-center">
          <div>
            <h1 className="text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-6xl">
              Crypto Payments <span className="block text-blue-200">Without Intermediaries</span>
            </h1>
            <p className="mt-6 text-xl text-indigo-100 max-w-3xl leading-relaxed">
              Permissionless payment infrastructure that operates directly at the blockchain level.
              Integrate cryptocurrency payments without accounts, logins, or giving up control of funds.
            </p>
            <div className="mt-10 flex flex-col sm:flex-row gap-4">
              <Button
                href="/docs"
                variant="white"
              >
                Start Integrating
              </Button>
              <Button
                href="/github"
                variant="translucent"
              >
                View on GitHub
              </Button>
            </div>
          </div>
          <div className="mt-12 lg:mt-0">
            <div className="relative bg-indigo-900 bg-opacity-30 rounded-2xl p-2 backdrop-blur-sm shadow-xl">
              <CodeBlock code={HERO_CODE_EXAMPLE} language="javascript" />
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}