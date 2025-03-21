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
        answer: "zkpay is a meticulously crafted decentralized payment infrastructure that operates natively at the blockchain level. We enable merchants to integrate seamless cryptocurrency transactions with unparalleled ease, eliminating the need for accounts, logins, or custodial oversight. Our advanced technology empowers businesses to process payments with the same permissionless integrity inherent to blockchain ecosystems."
      },
      {
        question: "How does zkpay's infrastructure function?",
        answer: "Our infrastructure elegantly extends the blockchain’s capabilities, utilizing smart contracts to facilitate secure, direct peer-to-peer transactions. Through a suite of refined tools—APIs, SDKs, and tailored plugins—we manage the intricacies of blockchain interactions, delivering a streamlined experience for merchants without the burden of traditional account setups or onboarding complexities."
      },
      {
        question: "What sets zkpay apart from traditional payment processors?",
        answer: "In contrast to conventional payment processors, zkpay offers a fully permissionless and non-custodial framework, requiring no account creation or KYC procedures. This transformative approach eliminates onboarding delays, reducing setup time from weeks to mere hours, while ensuring merchants retain absolute control over their transactions. zkpay operates as a foundational blockchain infrastructure rather than a traditional intermediary service."
      }
    ]
  },
  {
    category: "Merchant Solutions",
    questions: [
      {
        question: "How can merchants integrate zkpay without an account?",
        answer: "Our permissionless architecture empowers merchants to integrate directly with our smart contracts using our robust SDKs and APIs—no accounts or approvals required. By simply incorporating our libraries and configuring preferences, merchants can begin accepting payments instantly, mirroring the blockchain’s open and frictionless design."
      },
      {
        question: "Which blockchains are supported by zkpay?",
        answer: "zkpay is engineered to operate on any blockchain with smart contract functionality, leveraging these capabilities for seamless performance. We currently prioritize EVM-compatible networks—including Ethereum, Base, Arbitrum, Optimism, and BNB Smart Chain—due to their widespread adoption and mature ecosystems. Our dedicated team is actively expanding support for additional chains and currencies with precision and speed."
      },
      {
        question: "Which cryptocurrencies does zkpay support?",
        answer: "We accommodate native currencies and standardized token formats across supported smart contract-enabled blockchains. On EVM networks, this includes ETH and ERC-20 tokens such as prominent stablecoins like USDC, USDT, and more. For other blockchains, we seamlessly support their native tokens and established token standards."
      }
    ]
  },
  {
    category: "Technical Architecture",
    questions: [
      {
        question: "Why does zkpay rely on smart contract functionality?",
        answer: "zkpay harnesses smart contracts to deliver secure, programmable payment flows without the need for accounts or fund custody. This sophisticated approach enables features such as atomic transactions, conditional payments, and on-chain verification—ensuring a decentralized experience underpinned by the blockchain’s inherent security and transparency."
      },
      {
        question: "How does zkpay’s permissionless design ensure security?",
        answer: "Our permissionless architecture is fortified by the blockchain’s robust security model and meticulously audited smart contracts. All payment logic is executed transparently on-chain via immutable contracts, openly verifiable by all. We uphold the highest standards through formal verification, exhaustive testing, and open-source transparency, fostering trust through rigorous design rather than centralized controls."
      },
      {
        question: "Is zkpay truly non-custodial? Who controls the customer’s deposit address?",
        answer: "Absolutely, zkpay is fully non-custodial. For each transaction, a dedicated smart contract is deployed—immutable and programmed solely to transfer funds to the merchant’s designated address upon completion. This ensures that neither zkpay nor any third party ever assumes control over customer funds throughout the payment process."
      }
    ]
  },
  {
    category: "Compliance & Responsibility",
    questions: [
      {
        question: "Who bears responsibility for regulatory compliance on zkpay?",
        answer: "As a decentralized infrastructure akin to the blockchain itself, zkpay places compliance responsibility on individual merchants and their customers, in accordance with their respective jurisdictions. We provide a reliable technical foundation for transactions, yet we do not oversee or influence their purpose—leaving compliance obligations to the participants, as with any blockchain-based system."
      },
      {
        question: "Does zkpay enforce KYC or transaction monitoring?",
        answer: "No. Operating as a permissionless protocol at the blockchain level, zkpay neither implements KYC nor conducts transaction monitoring. Mirroring the blockchain’s open nature, we collect no user data, ensuring a pure infrastructure experience. Merchants requiring such measures for compliance must independently adopt suitable tools alongside our platform."
      },
      {
        question: "How should merchants address compliance when using zkpay?",
        answer: "Merchants are encouraged to engage legal counsel with expertise in blockchain regulations pertinent to their jurisdictions. While zkpay imposes no compliance mandates, merchants may need to establish tailored processes based on their operational scope and regulatory landscape. Additional compliance solutions can be seamlessly integrated with our infrastructure as needed."
      }
    ]
  },
  {
    category: "Integration & Implementation",
    questions: [
      {
        question: "How swiftly can merchants deploy zkpay?",
        answer: "With no account creation or approval hurdles, merchants can deploy zkpay in hours rather than days or weeks. Our developer-centric design—complete with comprehensive documentation, pre-built code samples, and direct smart contract access—enables rapid, production-ready implementations without delays typically associated with onboarding."
      },
      {
        question: "What technical expertise is needed to integrate zkpay?",
        answer: "Integration demands only a foundational understanding of blockchain principles and standard web development proficiency. Our platform abstracts much of the underlying complexity, supported by detailed documentation and practical examples. Even teams new to blockchain can confidently adopt zkpay with our step-by-step guides, ensuring a smooth and efficient onboarding experience."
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
          zkpay delivers a sophisticated payment infrastructure seamlessly embedded at the blockchain level, empowering merchants to adopt cryptocurrency transactions without the need for accounts, logins, or intermediary approvals. Designed with the same permissionless ethos as the blockchain, our solution ensures elegance and efficiency. Below, we provide detailed answers to frequently asked questions about our innovative approach and robust technology.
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
              href="https://github.com/zkpaycc"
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