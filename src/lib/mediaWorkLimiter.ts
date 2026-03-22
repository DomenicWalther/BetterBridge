/**
 * Single global pool for `ensure_preview` and `ensure_thumbnail` IPC (max concurrent = 12).
 *
 * Priority when competing (user-facing terms):
 * 1. Full-res for the current image (`ensure_preview` for selection) — highest
 * 2. Low-res everywhere (`ensure_thumbnail` for filmstrip / underlay) — fast browsing
 * 3. Full-res prefetch for other files (`ensure_preview` background) — lowest
 */

export const THUMBNAIL_MAX_CONCURRENT = 12;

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

const canStartSelectedPreviewHead = (): boolean => {
  if (selectedPreviewQueue.length === 0) return false;
  const w = selectedPreviewQueue[0];
  return selectedPreviewRunning < w.cap;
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
    if (thumbWaitQueue.length > 0) {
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

/** Full-res `ensure_preview` for the currently selected image — runs before thumbs and background prefetch. */
export async function withSelectedPreviewConcurrency<T>(
  maxConcurrent: number,
  fn: () => Promise<T>,
): Promise<T> {
  const cap = Math.max(1, maxConcurrent);

  await new Promise<void>((resolve) => {
    if (selectedPreviewRunning < cap && globalActive() < THUMBNAIL_MAX_CONCURRENT) {
      selectedPreviewRunning++;
      notify();
      resolve();
    } else {
      selectedPreviewQueue.push({ cap, resolve });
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

/** Low-res `ensure_thumbnail` — after selected full-res, before background full-res prefetch. */
export async function withThumbnailConcurrency<T>(
  fn: () => Promise<T>,
): Promise<T> {
  await new Promise<void>((resolve) => {
    if (globalActive() >= THUMBNAIL_MAX_CONCURRENT) {
      thumbWaitQueue.push(resolve);
      notify();
      return;
    }
    if (canStartSelectedPreviewHead()) {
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

/** Full-res `ensure_preview` for non-selected prefetch — lowest priority. */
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
    if (canStartSelectedPreviewHead()) {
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
