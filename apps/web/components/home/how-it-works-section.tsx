import Container from '@/components/ui/container';
import SectionHeading from '@/components/ui/section-heading';
import StepCard from './step-card';

const steps = [
  {
    number: 1,
    title: "Integrate Our SDK",
    description: "Add our SDK to your application with a simple package installation. No API keys, no account creation, no approval process.",
    code: `// Install our SDK
npm install @zkpay/sdk

// Import in your application
import { createPayment } from '@zkpay/sdk';`
  },
  {
    number: 2,
    title: "Configure Payment Options",
    description: "Define which cryptocurrencies you accept, set payment parameters, and customize the checkout experience to match your business needs.",
    code: `// Configure payment options
const config = {
  acceptedCurrencies: ['ETH', 'USDC', 'DAI'],
  merchantAddress: '0x1234...',
  confirmations: 2,
  autoConvert: {
    enabled: true,
    toCurrency: 'USDC'
  }
};`
  },
  {
    number: 3,
    title: "Start Accepting Payments",
    description: "Generate payment requests and receive funds directly to your wallet. Monitor transactions in real-time without any intermediary controlling your funds.",
    code: `// Create a payment request
const paymentRequest = await createPayment({
  amount: '250.00',
  currency: 'USDC',
  orderId: 'ORDER-789',
  redirectUrl: 'https://your-store.com/thank-you'
});

// Funds go directly to your wallet`
  }
];

export default function HowItWorksSection() {
  return (
    <section className="py-20 bg-gray-50">
      <Container>
        <SectionHeading
          title="How It Works"
          description="Direct blockchain integration without traditional payment processing barriers"
          centered
        />

        <div className="relative mt-16">
          {/* Line connecting steps */}
          <div className="hidden md:block absolute left-1/2 top-0 bottom-0 w-0.5 bg-indigo-100 -translate-x-1/2"></div>

          {steps.map((step, index) => (
            <StepCard
              key={index}
              number={step.number}
              title={step.title}
              description={step.description}
              code={step.code}
              isEven={step.number % 2 === 0}
            />
          ))}
        </div>
      </Container>
    </section>
  );
}