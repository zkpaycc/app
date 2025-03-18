import CodeBlock from '@/components/home/code-block';

interface StepCardProps {
  number: number;
  title: string;
  description: string;
  code: string;
  isEven: boolean;
}

export default function StepCard({
  number,
  title,
  description,
  code,
  isEven
}: StepCardProps) {
  return (
    <div className="relative md:grid md:grid-cols-2 md:gap-12 md:items-center mb-12 md:mb-24">
      <div className={isEven ? "md:order-2" : "md:text-right"}>
        <div className={`inline-flex items-center justify-center w-12 h-12 rounded-full bg-indigo-600 text-white text-xl font-bold mb-4 ${!isEven ? "md:ml-auto" : ""}`}>
          {number}
        </div>
        <h3 className="text-xl font-bold text-gray-900 mb-2">{title}</h3>
        <p className="text-gray-600 leading-relaxed">{description}</p>
      </div>
      <div className={`mt-8 md:mt-0 ${isEven ? "md:order-1" : ""}`}>
        <CodeBlock
          code={code}
          className="bg-white rounded-xl p-6 shadow-sm border border-gray-100"
        />
      </div>
    </div>
  );
}