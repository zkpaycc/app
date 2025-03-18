import Container from '@/components/ui/container';
import SectionHeading from '@/components/ui/section-heading';
import {
  BoltIcon,
  LockClosedIcon,
  ShieldCheckIcon,
  BanknotesIcon
} from '@heroicons/react/24/outline';

interface BenefitProps {
  icon: React.ElementType;
  title: string;
  description: string;
}

function Benefit({ icon: Icon, title, description }: BenefitProps) {
  return (
    <div className="bg-white p-6 rounded-xl border border-gray-100 shadow-sm">
      <div className="text-indigo-600 mb-4">
        <Icon className="h-8 w-8" />
      </div>
      <h3 className="text-lg font-semibold text-gray-900 mb-2">{title}</h3>
      <p className="text-gray-600">{description}</p>
    </div>
  );
}

const benefits = [
  {
    icon: BoltIcon,
    title: "Instant Integration",
    description: "Start accepting crypto payments in hours, not weeks. No lengthy approval processes or complex onboarding."
  },
  {
    icon: LockClosedIcon,
    title: "Complete Control",
    description: "Your funds remain under your control at all times. No third party ever takes custody of your assets."
  },
  {
    icon: ShieldCheckIcon,
    title: "Enhanced Security",
    description: "Eliminate counterparty risk with direct blockchain transactions secured by audited smart contracts."
  },
  {
    icon: BanknotesIcon,
    title: "Lower Costs",
    description: "Save on payment processing fees with our transparent pricing and elimination of unnecessary intermediaries."
  }
];

export default function BenefitsSection() {
  return (
    <section className="py-20 bg-white">
      <Container>
        <SectionHeading
          title="Why Choose Our Platform"
          description="True decentralization with the convenience of modern payment infrastructure"
          centered
        />

        <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-4 mt-16">
          {benefits.map((benefit, index) => (
            <Benefit
              key={index}
              icon={benefit.icon}
              title={benefit.title}
              description={benefit.description}
            />
          ))}
        </div>
      </Container>
    </section>
  );
}