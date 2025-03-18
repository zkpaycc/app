import Container from '@/components/ui/container';
import SectionHeading from '../ui/section-heading';
import FeatureCard from './feature-card';
import { LockClosedIcon, ShieldCheckIcon, CubeTransparentIcon } from '@heroicons/react/24/outline';

const features = [
  {
    icon: LockClosedIcon,
    title: "No Accounts Required",
    description: "Integrate directly with our smart contracts without creating accounts or going through approval processes. Start accepting payments immediately with no traditional onboarding friction."
  },
  {
    icon: ShieldCheckIcon,
    title: "Non-Custodial by Design",
    description: "We never touch merchants' or customers' funds at any point. Payments flow directly between parties through secure smart contracts, eliminating counterparty risk."
  },
  {
    icon: CubeTransparentIcon,
    title: "Smart Contract Powered",
    description: "Built for any blockchain with smart contract capabilities, with current focus on EVM-compatible chains. Leverage programmable money for advanced payment flows."
  }
];

export default function FeaturesSection() {
  return (
    <section className="py-20 bg-white">
      <Container>
        <SectionHeading
          title="Blockchain-Level Payment Infrastructure"
          description="Our platform provides the tools merchants need to accept cryptocurrency payments with the same permissionless nature as the blockchain itself."
          centered
        />

        <div className="grid grid-cols-1 gap-8 md:grid-cols-2 lg:grid-cols-3 mt-16">
          {features.map((feature, index) => (
            <FeatureCard
              key={index}
              icon={<feature.icon className="h-6 w-6" />}
              title={feature.title}
              description={feature.description}
            />
          ))}
        </div>
      </Container>
    </section>
  );
}