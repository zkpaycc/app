import { Metadata } from 'next';
import HeroSection from '@/components/home/hero-section';
import FeaturesSection from '@/components/home/features-section';
import HowItWorksSection from '@/components/home/how-it-works-section';
import BenefitsSection from '@/components/home/benefits-section';
import CtaSection from '@/components/home/cta-section';
import SupportedChains from '@/components/home/supported-chains';

export const metadata: Metadata = {
  title: 'zkpay - Decentralized Crypto Payment Infrastructure',
  description: 'Permissionless blockchain payment infrastructure for merchants. Integrate cryptocurrency payments without accounts, logins, or custody of funds.',
};

export default function HomePage() {
  return (
    <main>
      <HeroSection />
      <FeaturesSection />
      <HowItWorksSection />
      <BenefitsSection />
      <CtaSection />
      <SupportedChains />
    </main>
  );
}