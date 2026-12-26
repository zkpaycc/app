const MOST_CHARACTERS = 500;

/** What a contract or a node says can be megabytes long and hold characters that Postgres refuses. */
export function cleanForeignText(text: string): string {
  const start = text.slice(0, MOST_CHARACTERS).replace(/\p{Cc}+/gu, ' ');
  // A part of a string keeps all of it in memory, a copy does not.
  return Buffer.from(start).toString();
}
