/** `9999-12-31T23:59:59Z`, the last second RFC 3339 can write, in seconds since 1970. */
export const MAX_RFC3339_EPOCH_SECONDS = 253_402_300_799n;

const ISO_LENGTH_UP_TO_YEAR_9999 = 24;

export function formatUtcSeconds(time: Date | string): string {
  const iso = new Date(time).toISOString();
  if (iso.length !== ISO_LENGTH_UP_TO_YEAR_9999) {
    throw new RangeError(`${iso} is outside the years RFC 3339 can write`);
  }
  return `${iso.slice(0, 19)}Z`;
}

export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Compares runs of digits as numbers and everything else by its bytes: `log:2` is before `log:10`. */
export function naturalCompareSource(a: string, b: string): number {
  const runsOfA = splitDigits(a);
  const runsOfB = splitDigits(b);
  for (const [i, runOfA] of runsOfA.entries()) {
    const runOfB = runsOfB[i];
    if (runOfB === undefined) return 1;
    const order = isDigits(runOfA) && isDigits(runOfB)
      ? Number(BigInt(runOfA) - BigInt(runOfB))
      : compareUtf8Bytes(runOfA, runOfB);
    if (order !== 0) return order;
  }
  return runsOfA.length - runsOfB.length;
}

/** Sorts by the bytes of the key. An object cannot keep that order for keys that look like numbers. */
export function sortMetadataEntriesUtf8(
  metadata: Readonly<Record<string, string>>,
): (readonly [string, string])[] {
  return Object.entries(metadata).sort(([a], [b]) => compareUtf8Bytes(a, b));
}

export function formatPaymentRefWithHyphen(ref: string): string {
  return `${ref.slice(0, 5)}-${ref.slice(5)}`;
}

function splitDigits(text: string): readonly string[] {
  return text.match(/[0-9]+|[^0-9]+/g) ?? [];
}

function isDigits(run: string): boolean {
  return /^[0-9]/.test(run);
}
