/** Folder-level thumbnail cache progress (how many filmstrip thumbs are ready vs total images). */

const listeners = new Set<() => void>();

export type MediaFolderThumbProgress = {
  total: number;
  ready: number;
};

let total = 0;
let ready = 0;

let snapshotCache: MediaFolderThumbProgress | null = null;
let snapshotKey = "";

export const getMediaFolderThumbProgress = (): MediaFolderThumbProgress => {
  const key = `${total}:${ready}`;
  if (snapshotCache && snapshotKey === key) return snapshotCache;
  snapshotKey = key;
  snapshotCache = { total, ready };
  return snapshotCache;
};

export const setMediaFolderThumbProgress = (next: MediaFolderThumbProgress): void => {
  if (next.total === total && next.ready === ready) return;
  total = next.total;
  ready = next.ready;
  snapshotCache = null;
  snapshotKey = "";
  for (const l of listeners) l();
};

export const resetMediaFolderThumbProgress = (): void => {
  setMediaFolderThumbProgress({ total: 0, ready: 0 });
};

export const subscribeMediaFolderThumbProgress = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
