interface CodeBlockProps {
  code: string;
  language?: string;
  className?: string;
}

export default function CodeBlock({ code, language = 'javascript', className = '' }: CodeBlockProps) {
  return (
    <div className={`rounded-xl overflow-hidden bg-gradient-to-br from-gray-900 to-indigo-900 shadow-inner ${className}`}>
      <div className="p-6">
        <pre className="text-sm text-blue-100 font-mono overflow-x-auto">
          <code>{code}</code>
        </pre>
      </div>
    </div>
  );
}