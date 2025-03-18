import { ReactNode } from 'react';

interface SectionHeadingProps {
  children: ReactNode;
}

export default function SectionHeading({ children }: SectionHeadingProps) {
  return (
    <div className="border-b border-gray-200 pb-4 mb-8">
      <h2 className="text-2xl font-bold text-indigo-900">{children}</h2>
    </div>
  );
}