'use client';

import { useState } from 'react';
import { ChevronDownIcon } from '@heroicons/react/24/outline';

interface FaqItem {
  question: string;
  answer: string;
}

interface FaqAccordionProps {
  items: FaqItem[];
}

export default function FaqAccordion({ items }: FaqAccordionProps) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  const toggleAccordion = (index: number) => {
    setOpenIndex(openIndex === index ? null : index);
  };

  return (
    <div className="mt-6 space-y-5">
      {items.map((item, index) => (
        <div
          key={index}
          className="border border-gray-200 rounded-xl overflow-hidden transition-all duration-200 hover:border-indigo-300 hover:shadow-sm"
        >
          <button
            onClick={() => toggleAccordion(index)}
            className="flex justify-between items-center w-full px-7 py-6 text-left bg-white"
            aria-expanded={openIndex === index}
          >
            <span className="text-lg font-medium text-gray-900">{item.question}</span>
            <ChevronDownIcon
              className={`w-5 h-5 text-indigo-600 transition-transform duration-300 ${openIndex === index ? 'transform rotate-180' : ''
                }`}
            />
          </button>
          <div
            className={`px-7 overflow-hidden transition-all duration-300 ${openIndex === index ? 'max-h-[800px] pb-7' : 'max-h-0'
              }`}
          >
            <p className="text-gray-700 leading-relaxed">{item.answer}</p>
          </div>
        </div>
      ))}
    </div>
  );
}