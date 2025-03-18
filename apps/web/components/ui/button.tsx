import Link from 'next/link';
import { ReactNode } from 'react';

type ButtonVariant = 'primary' | 'white' | 'translucent' | 'outline';

interface ButtonProps {
  children: ReactNode;
  href?: string;
  variant?: ButtonVariant;
  onClick?: () => void;
  className?: string;
  type?: 'button' | 'submit' | 'reset';
}

export default function Button({
  children,
  href,
  variant = 'primary',
  onClick,
  className = '',
  type = 'button',
}: ButtonProps) {
  const baseStyles = "inline-flex items-center justify-center rounded-lg px-6 py-3.5 text-base font-medium focus:outline-none focus:ring-2 focus:ring-offset-2 transition-all duration-200";

  const variantStyles = {
    primary: "bg-indigo-700 text-white hover:bg-indigo-800 focus:ring-indigo-500 focus:ring-offset-indigo-200",
    white: "bg-white text-indigo-700 hover:bg-indigo-50 focus:ring-white focus:ring-offset-indigo-700 shadow-sm",
    translucent: "bg-indigo-600 bg-opacity-20 text-white hover:bg-opacity-30 focus:ring-white focus:ring-offset-indigo-700 border border-transparent",
    outline: "bg-transparent border border-gray-300 text-gray-700 hover:bg-gray-50 focus:ring-indigo-500 focus:ring-offset-white",
  };

  const styles = `${baseStyles} ${variantStyles[variant]} ${className}`;

  if (href) {
    return (
      <Link href={href} className={styles}>
        {children}
      </Link>
    );
  }

  return (
    <button type={type} onClick={onClick} className={styles}>
      {children}
    </button>
  );
}