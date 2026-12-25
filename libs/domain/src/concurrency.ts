/** After a failure it starts no more, and fails once those under way are done. */
export async function mapConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  let hasFailed = false;
  const work = async (): Promise<void> => {
    for (const [i, item] of queue) {
      if (hasFailed) return;
      results[i] = await map(item);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, work);
  try {
    await Promise.all(workers);
  } catch (error) {
    hasFailed = true;
    await Promise.allSettled(workers);
    throw error;
  }
  return results;
}
