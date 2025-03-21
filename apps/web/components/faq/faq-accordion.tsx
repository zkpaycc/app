'use client';

import { useState, useEffect } from 'react';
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

  // Function to generate a URL-friendly anchor ID from the question text
  const generateAnchorId = (question: string) => {
    return question
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-') // Replace non-alphanumeric chars with hyphens
      .replace(/(^-|-$)/g, '');    // Remove leading/trailing hyphens
  };

  useEffect(() => {
    const hash = window.location.hash.slice(1); // Remove the '#' from hash
    if (hash) {
      const index = items.findIndex(
        (item) => generateAnchorId(item.question) === hash
      );
      if (index !== -1) {
        setOpenIndex(index);
        // Smoothly scroll to the item
        document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth' });
      }
    }
  }, [items]);

  const toggleAccordion = (index: number) => {
    setOpenIndex(openIndex === index ? null : index);

    const anchorId = generateAnchorId(items[index].question);
    window.history.pushState(null, '', `#${anchorId}`);
  };

  return (
    <div className="mt-6 space-y-5">
      {items.map((item, index) => {
        const anchorId = generateAnchorId(item.question);
        return (
          <div
            key={index}
            id={anchorId} // Assign the ID to the container for scrolling
            className="border border-gray-200 rounded-xl overflow-hidden transition-all duration-200 hover:border-indigo-300 hover:shadow-sm"
          >
            <button
              onClick={() => toggleAccordion(index)}
              className="flex justify-between items-center w-full px-7 py-6 text-left bg-white"
              aria-expanded={openIndex === index}
              aria-controls={`faq-answer-${index}`}
            >
              <span className="text-lg font-medium text-gray-900">
                {item.question}
              </span>
              <ChevronDownIcon
                className={`w-5 h-5 text-indigo-600 transition-transform duration-300 ${openIndex === index ? 'transform rotate-180' : ''
                  }`}
              />
            </button>
            <div
              id={`faq-answer-${index}`} // Unique ID for accessibility
              className={`px-7 overflow-hidden transition-all duration-300 ${openIndex === index ? 'max-h-[800px] pb-7' : 'max-h-0'
                }`}
            >
              <p className="text-gray-700 leading-relaxed">{item.answer}</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}