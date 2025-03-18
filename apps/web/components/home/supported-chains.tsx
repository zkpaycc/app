import Container from '@/components/ui/container';

const supportedChains = [
  "Ethereum",
  "Polygon",
  "Arbitrum",
  "Optimism"
];

export default function SupportedChains() {
  return (
    <section className="py-16 bg-white">
      <Container>
        <div className="text-center mb-10">
          <h2 className="text-xl font-semibold text-gray-900">
            Built for the decentralized future
          </h2>
        </div>
        <div className="grid grid-cols-2 gap-8 md:grid-cols-4">
          {supportedChains.map((chain, index) => (
            <div key={index} className="flex justify-center items-center">
              <div className="h-12 text-gray-400">{chain}</div>
            </div>
          ))}
        </div>
      </Container>
    </section>
  );
}