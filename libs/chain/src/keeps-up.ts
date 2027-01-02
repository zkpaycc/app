const STANDSTILL_AFTER_MS = 2 * 60_000;

/** For a node that has to know the newest blocks, as one that stands still denies whatever is new. */
export function assertKeepsUp(newestBlockAt: Date): void {
  const behindMs = Date.now() - newestBlockAt.getTime();
  if (behindMs <= STANDSTILL_AFTER_MS) return;
  throw new Error(`The newest block of the node is ${String(Math.round(behindMs / 1_000))} s old`);
}
