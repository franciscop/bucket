/** Runs `fn` for every item, up to `size` at once. */
export async function pool<T>(
  items: T[],
  size: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  // Shared, so each worker takes the next item that nobody has.
  const queue = items.values();
  const work = async () => {
    for (const item of queue) await fn(item);
  };
  const workers = Math.min(items.length, size);
  await Promise.all(Array.from({ length: workers }, work));
}
