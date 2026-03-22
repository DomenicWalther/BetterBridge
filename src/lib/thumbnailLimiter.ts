/** Limits concurrent thumbnail generation so the Rust side is not flooded. */
/** Higher throughput warms large folders faster; Rust still does disk cache + decode work. */
const MAX_CONCURRENT = 12;

let active = 0;
const waitQueue: Array<() => void> = [];

export async function withThumbnailConcurrency<T>(
  fn: () => Promise<T>,
): Promise<T> {
  await new Promise<void>((resolve) => {
    if (active < MAX_CONCURRENT) {
      active++;
      resolve();
    } else {
      waitQueue.push(() => {
        active++;
        resolve();
      });
    }
  });
  try {
    return await fn();
  } finally {
    active--;
    const next = waitQueue.shift();
    if (next) next();
  }
}
