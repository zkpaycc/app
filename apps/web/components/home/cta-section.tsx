import Container from '@/components/ui/container';
import Button from '@/components/ui/button';

export default function CtaSection() {
  return (
    <section className="py-20 bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800">
      <Container className="text-center">
        <h2 className="text-3xl font-bold text-white sm:text-4xl">
          Ready to integrate crypto payments?
        </h2>
        <p className="mt-4 text-xl text-indigo-100 max-w-3xl mx-auto">
          Start accepting cryptocurrency payments with true blockchain-level security and control.
        </p>
        <div className="mt-10 space-x-4">
          <Button 
            href="/docs" 
            variant="white"
          >
            Get Started
          </Button>
          <Button 
            href="/faq" 
            variant="translucent"
          >
            Read FAQ
          </Button>
        </div>
      </Container>
    </section>
  );
}