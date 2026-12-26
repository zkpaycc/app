import { formatUtcSeconds } from '@app/domain';

export interface SigningText {
  readonly title: string;
  readonly merchant: { readonly id: string; readonly displayName: string | null };
  readonly origin: string;
  readonly lines: readonly string[];
  readonly nonce: string;
  readonly issuedAt: Date;
}

export function buildSigningText(text: SigningText): string {
  const { title, merchant, origin, lines, nonce, issuedAt } = text;
  const written = [
    `zkpay: ${title}`,
    '',
    `Merchant: ${merchant.displayName ?? 'Merchant'} (${merchant.id})`,
    `Origin: ${origin}`,
    ...lines,
    `Nonce: ${nonce}`,
    `Issued At: ${formatUtcSeconds(issuedAt)}`,
  ];
  if (written.some((line) => line.includes('\n'))) {
    throw new Error('A value in a signing text may not add a line of its own');
  }
  return written.join('\n');
}
