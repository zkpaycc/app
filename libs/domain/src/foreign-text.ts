const MOST_CHARACTERS = 500;

export function cleanForeignText(text: string): string {
  const start = text.slice(0, MOST_CHARACTERS).replace(/\p{Cc}+/gu, ' ');
  // A slice keeps the whole string in memory, a copy does not.
  return Buffer.from(start).toString();
}
