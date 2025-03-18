interface SectionHeadingProps {
  title: string;
  description?: string;
  centered?: boolean;
}

export default function SectionHeading({
  title,
  description,
  centered = false
}: SectionHeadingProps) {
  return (
    <div className={centered ? "text-center" : ""}>
      <h2 className="text-3xl font-bold text-gray-900 sm:text-4xl">
        {title}
      </h2>
      {description && (
        <p className={`mt-4 text-xl text-gray-600 ${centered ? "max-w-3xl mx-auto" : ""}`}>
          {description}
        </p>
      )}
    </div>
  );
}