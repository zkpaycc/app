import { Metadata } from 'next';
import FaqAccordion from '@/components/faq/faq-accordion';
import SectionHeading from '@/components/faq/section-heading';

export const metadata: Metadata = {
  title: 'zkpay - Frequently Asked Questions',
  description: 'Learn about our decentralized cryptocurrency payment infrastructure designed for merchants seeking secure, non-custodial payment solutions on smart contract-enabled blockchains.',
};

const faqItems = [
  {
    category: "Platform Overview",
    questions: [
      {
        question: "What is zkpay?",
        answer: "zkpay is a decentralized cryptocurrency payment infrastructure that operates directly at the blockchain level. We empower merchants with seamless blockchain payment integration without requiring accounts, logins, or custody of funds. Our technology enables businesses to accept and process cryptocurrency transactions with the same permissionless nature as the blockchain itself."
      },
      {
        question: "How does zkpay's infrastructure work?",
        answer: "Our infrastructure functions as an extension of the blockchain itself, leveraging smart contracts to facilitate direct peer-to-peer transactions. We provide the technical framework—including APIs, SDKs, and specialized plugins—that interacts with these smart contracts, handling the complexities of blockchain interactions without requiring merchants to create accounts or go through traditional onboarding processes."
      },
      {
        question: "What distinguishes zkpay from traditional payment processors?",
        answer: "Unlike traditional payment processors, we operate on a fully permissionless, non-custodial model with no account creation or KYC requirements for integration. This fundamental difference eliminates traditional onboarding friction, reduces implementation time from weeks to hours, and ensures that merchants maintain complete sovereignty over their transactions. Our solution functions more like blockchain infrastructure than a traditional payment service."
      }
    ]
  },
  {
    category: "Merchant Solutions",
    questions: [
      {
        question: "How can merchants integrate zkpay without creating an account?",
        answer: "Our permissionless architecture allows merchants to integrate directly with our smart contracts through our SDKs and APIs without creating accounts or going through approval processes. Simply import our libraries, configure your preferred parameters, and begin accepting payments immediately. This approach mirrors the blockchain's own permissionless nature, allowing for immediate implementation without traditional onboarding friction."
      },
      {
        question: "Which blockchains does your platform support?",
        answer: "Our platform works with any blockchain that supports smart contract functionality, as our infrastructure relies on these capabilities to operate. Currently, we're primarily focused on EVM-compatible networks such as Ethereum, Polygon, Arbitrum, Optimism, Avalanche C-Chain, and BNB Smart Chain due to their widespread adoption and robust developer ecosystems. However, our architecture is designed to be compatible with any blockchain that offers comparable smart contract capabilities."
      },
      {
        question: "Which cryptocurrencies does your platform support?",
        answer: "We support native currencies and standard token formats on smart contract-enabled blockchains. On EVM chains, this includes ETH and any ERC-20 tokens such as major stablecoins like USDC, USDT, and DAI. For other supported blockchains, we work with their native tokens and standard token implementations. Our smart contract architecture allows merchants to accept any compatible token with minimal configuration."
      },
      {
        question: "How does zkpay handle exchange rate volatility?",
        answer: "We address exchange rate volatility through several merchant-configurable options built into our smart contracts. Our infrastructure can access real-time price data through decentralized oracles, enable automatic settlement into stablecoins, and interact with decentralized exchange protocols for immediate currency conversion—all without requiring account creation or centralized custody."
      }
    ]
  },
  {
    category: "Technical Architecture",
    questions: [
      {
        question: "Why does zkpay require smart contract capability?",
        answer: "Our infrastructure relies on smart contracts to create secure, programmable payment flows without requiring accounts or taking custody of funds. Smart contracts enable us to implement features like atomic transactions, conditional payments, and secure verification directly on-chain. This requirement allows us to deliver a truly decentralized payment experience while maintaining the security and transparency benefits of blockchain technology."
      },
      {
        question: "How does your permissionless architecture ensure security?",
        answer: "Our permissionless architecture leverages the inherent security of blockchain technology and audited smart contracts. All payment logic executes on-chain through immutable smart contracts that anyone can verify. We implement rigorous security practices including formal verification, comprehensive testing, and open-source code that allows for community review. This approach provides security through transparency rather than through access control or centralized validation."
      },
      {
        question: "How does your platform handle transaction confirmations?",
        answer: "Our smart contracts monitor transaction confirmations directly on-chain, with configurable confirmation thresholds based on transaction value and risk assessment. We leverage the finality characteristics of different blockchains to optimize the balance between security and user experience. For chains with fast finality, we can enable near-instant transaction confirmation while maintaining robust security guarantees."
      }
    ]
  },
  {
    category: "Compliance & Responsibility",
    questions: [
      {
        question: "Who is responsible for regulatory compliance when using your platform?",
        answer: "Similar to the blockchain itself, our platform operates as infrastructure rather than a service provider. Merchants and their customers are individually responsible for compliance with the laws and regulations in their respective jurisdictions. We provide the technical infrastructure that enables transactions, but we do not monitor, approve, or have visibility into the purpose of transactions. Each participant must determine their own compliance requirements and implement appropriate measures."
      },
      {
        question: "Does zkpay implement KYC or transaction monitoring?",
        answer: "No. As a permissionless protocol operating at the blockchain level, we do not implement KYC, transaction monitoring, or other compliance measures. Similar to how the blockchain itself doesn't require identity verification, our infrastructure functions without collecting user information. Merchants who need these capabilities for regulatory compliance should implement them separately or consider integration with specialized compliance tools alongside our payment infrastructure."
      },
      {
        question: "How should merchants approach compliance when using your platform?",
        answer: "Merchants should consult with legal experts familiar with blockchain technology and applicable regulations in their jurisdictions. While our platform doesn't impose compliance requirements, merchants may need to implement their own compliance processes depending on their business model, transaction volumes, and regulatory environment. Some merchants may choose to integrate additional compliance tools that work alongside our payment infrastructure."
      }
    ]
  },
  {
    category: "Integration & Implementation",
    questions: [
      {
        question: "How quickly can merchants implement zkpay?",
        answer: "Without account creation or approval processes, merchants can implement our solution in hours rather than days or weeks. Our developer-focused approach provides clear documentation, ready-to-use code samples, and direct smart contract interaction. Technical teams can simply access our GitHub repositories, follow implementation guides, and deploy to production without waiting for account approval or completing onboarding procedures."
      },
      {
        question: "What technical expertise is required to integrate your platform?",
        answer: "Integration requires basic familiarity with blockchain concepts and standard web development skills. While our platform abstracts much of the blockchain complexity, development teams should have some understanding of wallets, transactions, and smart contracts. For teams new to blockchain technology, we provide comprehensive documentation with step-by-step implementation guides and sample code that can significantly flatten the learning curve."
      },
      {
        question: "What if a merchant needs assistance with implementation?",
        answer: "Despite our permissionless, no-account model, we offer various support channels for implementation assistance. Our public developer forum, documentation, and GitHub repositories serve as the primary resources. For specialized implementation needs, we offer consulting services on a project basis, though these are separate from the core infrastructure and optional for merchants who require additional support."
      }
    ]
  },
];

export default function FaqPage() {
  return (
    <main className="bg-white">
      {/* Hero section with refined gradient */}
      <div className="bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800">
        <div className="max-w-7xl mx-auto px-4 py-28 sm:px-6 lg:px-8 text-center">
          <h1 className="text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-6xl">
            Frequently Asked Questions
          </h1>
          <p className="mt-6 text-xl text-indigo-100 max-w-3xl mx-auto leading-relaxed">
            Understanding our permissionless blockchain payment infrastructure
          </p>
        </div>
      </div>

      {/* FAQ content with refined styling */}
      <div className="max-w-4xl mx-auto px-4 py-20 sm:px-6 lg:px-8">
        <p className="text-lg text-gray-700 mb-16 leading-relaxed">
          Our payment infrastructure operates directly at the blockchain level, enabling merchants to
          integrate cryptocurrency payments without accounts, logins, or approval processes. Designed to
          work with any blockchain that supports smart contracts, our architecture provides the same
          permissionless access as the blockchain itself. Below, we address common questions about our
          approach and technology.
        </p>

        {faqItems.map((category, index) => (
          <div key={index} className="mb-20">
            <SectionHeading>{category.category}</SectionHeading>
            <FaqAccordion items={category.questions} />
          </div>
        ))}

        <div className="mt-24 rounded-xl bg-gradient-to-br from-indigo-50 to-blue-50 p-10 shadow-sm border border-blue-100">
          <h2 className="text-2xl font-semibold text-indigo-900">Need technical assistance?</h2>
          <p className="mt-3 text-gray-700 leading-relaxed">
            While our platform does not require accounts or formal onboarding, our team is available to provide
            technical guidance for your implementation. Access our documentation, code repositories, and developer
            community to get started immediately.
          </p>
          <div className="mt-8 flex flex-col sm:flex-row gap-4">
            <a
              href="/docs"
              className="inline-flex items-center justify-center rounded-lg bg-indigo-700 px-6 py-3.5 text-base font-medium text-white shadow-sm hover:bg-indigo-800 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 transition-all duration-200"
            >
              Developer Documentation
            </a>
            <a
              href="/github"
              className="inline-flex items-center justify-center rounded-lg bg-white border border-gray-300 px-6 py-3.5 text-base font-medium text-indigo-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 transition-all duration-200"
            >
              GitHub Repository
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}