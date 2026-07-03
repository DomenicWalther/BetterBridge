/**
g * Single global pool for `ensure_preview` and `ensure_thumbnail` IPC.
 * Concurrency scales with logical CPU count so large folders use the machine fully;
 * capped to limit peak RAM from parallel RAW / preview decode.
 *
 * Priority when competing (user-facing terms):
 * 1. Bounded preview for the settled selection (`ensure_preview` ~1920px) — highest
 * 2. Low-res filmstrip (`ensure_thumbnail` ~512px) — second
 * 3. Background bounded previews for the rest of the folder — lowest
 *
 * Thumbs never defer just because a selected preview is *queued* (that used to starve the strip).
 */

const logicalCpus =
  typeof navigator !== "undefined" &&
  typeof navigator.hardwareConcurrency === "number" &&
  navigator.hardwareConcurrency > 0
    ? navigator.hardwareConcurrency
    : 8

/**
 * Concurrent decode/IPC jobs sharing one pool (thumbnails + previews).
 * Sized just above the Rust decode-thread count (rayon = logical CPUs): the backend queue
 * is FIFO, so priority only works if jobs wait *here* — a deep backend queue would let
 * low-priority thumbs run ahead of the image the user is looking at.
 */
export const THUMBNAIL_MAX_CONCURRENT = Math.min(
  32,
  Math.max(8, logicalCpus + 2),
)

/** Low-res lane cap — always leaves pool headroom for selected/read-ahead previews. */
export const THUMB_LANE_MAX_CONCURRENT = Math.max(
  4,
  THUMBNAIL_MAX_CONCURRENT - 4,
)

/**
 * Background full-res prefetch jobs allowed at once (within the shared pool).
 * Kept well below the Rust decode-thread count so the selected image and its
 * read-ahead window never wait behind folder-wide warming.
 */
export const BACKGROUND_PREVIEW_MAX_CONCURRENT = Math.max(
  2,
  Math.min(8, Math.floor(logicalCpus / 2)),
)

/** Selected-image / read-ahead full-res cap. */
export const SELECTED_PREVIEW_CAP_COLD = Math.min(
  8,
  Math.max(4, Math.floor(THUMBNAIL_MAX_CONCURRENT / 3)),
)

type PreviewWaiter = {
  cap: number;
  resolve: () => void;
};

let selectedPreviewRunning = 0;
const selectedPreviewQueue: PreviewWaiter[] = [];

let thumbRunning = 0;
const thumbWaitQueue: Array<() => void> = [];

let backgroundPreviewRunning = 0;
const backgroundPreviewQueue: PreviewWaiter[] = [];

const listeners = new Set<() => void>();

const globalActive = (): number =>
  selectedPreviewRunning + thumbRunning + backgroundPreviewRunning;

const notify = (): void => {
  for (const l of listeners) l();
};

const drain = (): void => {
  while (globalActive() < THUMBNAIL_MAX_CONCURRENT) {
    if (selectedPreviewQueue.length > 0) {
      const w = selectedPreviewQueue[0];
      if (selectedPreviewRunning < w.cap) {
        selectedPreviewQueue.shift();
        selectedPreviewRunning++;
        w.resolve();
        notify();
        continue;
      }
    }
    if (thumbWaitQueue.length > 0 && thumbRunning < THUMB_LANE_MAX_CONCURRENT) {
      const resolve = thumbWaitQueue.shift();
      if (resolve) {
        thumbRunning++;
        resolve();
        notify();
        continue;
      }
    }
    if (backgroundPreviewQueue.length > 0) {
      const w = backgroundPreviewQueue[0];
      if (backgroundPreviewRunning < w.cap) {
        backgroundPreviewQueue.shift();
        backgroundPreviewRunning++;
        w.resolve();
        notify();
        continue;
      }
    }
    break;
  }
};

export type PreviewConcurrencySnapshot = {
  active: number;
  queued: number;
};

export type ThumbnailConcurrencySnapshot = {
  active: number;
  queued: number;
  /** Shared IPC pool cap (low-res + full-res lanes), not thumb-only. */
  poolMaxConcurrent: number;
};

let previewSnapshotCache: PreviewConcurrencySnapshot | null = null;
let previewSnapshotKey = "";
let thumbSnapshotCache: ThumbnailConcurrencySnapshot | null = null;
let thumbSnapshotKey = "";

export const getPreviewConcurrencySnapshot = (): PreviewConcurrencySnapshot => {
  const key = `${selectedPreviewRunning}:${backgroundPreviewRunning}:${selectedPreviewQueue.length}:${backgroundPreviewQueue.length}`;
  if (previewSnapshotCache && previewSnapshotKey === key) return previewSnapshotCache;
  previewSnapshotKey = key;
  previewSnapshotCache = {
    active: selectedPreviewRunning + backgroundPreviewRunning,
    queued: selectedPreviewQueue.length + backgroundPreviewQueue.length,
  };
  return previewSnapshotCache;
};

export const getThumbnailConcurrencySnapshot = (): ThumbnailConcurrencySnapshot => {
  const key = `${thumbRunning}:${thumbWaitQueue.length}`;
  if (thumbSnapshotCache && thumbSnapshotKey === key) return thumbSnapshotCache;
  thumbSnapshotKey = key;
  thumbSnapshotCache = {
    active: thumbRunning,
    queued: thumbWaitQueue.length,
    poolMaxConcurrent: THUMBNAIL_MAX_CONCURRENT,
  };
  return thumbSnapshotCache;
};

export const subscribePreviewConcurrency = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const subscribeThumbnailConcurrency = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/**
 * Bounded `ensure_preview` (~1920px) for the selection / read-ahead — runs before thumbs
 * and background prefetch. `urgent` jumps the lane queue (image currently under the cursor).
 */
export async function withSelectedPreviewConcurrency<T>(
  maxConcurrent: number,
  fn: () => Promise<T>,
  options?: { urgent?: boolean },
): Promise<T> {
  const cap = Math.max(1, maxConcurrent);

  await new Promise<void>((resolve) => {
    if (selectedPreviewRunning < cap && globalActive() < THUMBNAIL_MAX_CONCURRENT) {
      selectedPreviewRunning++;
      notify();
      resolve();
    } else {
      const waiter = { cap, resolve };
      if (options?.urgent) selectedPreviewQueue.unshift(waiter);
      else selectedPreviewQueue.push(waiter);
      notify();
    }
  });

  try {
    return await fn();
  } finally {
    selectedPreviewRunning--;
    notify();
    drain();
  }
}

/** Low-res `ensure_thumbnail` — after selected preview, before background preview prefetch. */
export async function withThumbnailConcurrency<T>(
  fn: () => Promise<T>,
): Promise<T> {
  await new Promise<void>((resolve) => {
    if (
      globalActive() >= THUMBNAIL_MAX_CONCURRENT ||
      thumbRunning >= THUMB_LANE_MAX_CONCURRENT
    ) {
      thumbWaitQueue.push(resolve);
      notify();
      return;
    }
    thumbRunning++;
    notify();
    resolve();
  });

  try {
    return await fn();
  } finally {
    thumbRunning--;
    notify();
    drain();
  }
}

/** Bounded `ensure_preview` for non-selected prefetch — lowest priority. */
export async function withBackgroundPreviewConcurrency<T>(
  maxConcurrent: number,
  fn: () => Promise<T>,
): Promise<T> {
  const cap = Math.max(1, maxConcurrent);

  await new Promise<void>((resolve) => {
    if (globalActive() >= THUMBNAIL_MAX_CONCURRENT) {
      backgroundPreviewQueue.push({ cap, resolve });
      notify();
      return;
    }
    if (thumbWaitQueue.length > 0) {
      backgroundPreviewQueue.push({ cap, resolve });
      notify();
      return;
    }
    if (backgroundPreviewRunning < cap) {
      backgroundPreviewRunning++;
      notify();
      resolve();
      return;
    }
    backgroundPreviewQueue.push({ cap, resolve });
    notify();
  });

  try {
    return await fn();
  } finally {
    backgroundPreviewRunning--;
    notify();
    drain();
  }
}
