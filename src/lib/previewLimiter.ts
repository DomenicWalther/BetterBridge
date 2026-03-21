/**
 * Limits concurrent `ensure_preview` IPC. Each call passes its own `maxConcurrent`
 * (e.g. 1 while navigation is hot, 4 when cold) so hot navigation does not stack
 * behind cold prefetch work.
 */

type Waiter = {
  cap: number;
  resolve: () => void;
};

let active = 0;
const waitQueue: Waiter[] = [];

function releaseSlot(): void {
  active--;
  while (waitQueue.length > 0) {
    const w = waitQueue[0];
    if (active < w.cap) {
      waitQueue.shift();
      active++;
      w.resolve();
    } else {
      break;
    }
  }
}

export async function withPreviewConcurrency<T>(
  maxConcurrent: number,
  fn: () => Promise<T>,
): Promise<T> {
  const cap = Math.max(1, maxConcurrent);

  await new Promise<void>((resolve) => {
    if (active < cap) {
      active++;
      resolve();
    } else {
      waitQueue.push({ cap, resolve });
    }
  });

  try {
    return await fn();
  } finally {
    releaseSlot();
  }
}
