import { useSyncExternalStore } from "react";
import {
  getMediaFolderThumbProgress,
  subscribeMediaFolderThumbProgress,
} from "./mediaFolderThumbProgress";
import {
  getPreviewConcurrencySnapshot,
  subscribePreviewConcurrency,
} from "./previewLimiter";
import {
  getThumbnailConcurrencySnapshot,
  subscribeThumbnailConcurrency,
} from "./thumbnailLimiter";

export type MediaWorkSnapshot = {
  thumbnail: ReturnType<typeof getThumbnailConcurrencySnapshot>;
  preview: ReturnType<typeof getPreviewConcurrencySnapshot>;
  folder: ReturnType<typeof getMediaFolderThumbProgress>;
};

export const useMediaWorkSnapshot = (): MediaWorkSnapshot => {
  const thumbnail = useSyncExternalStore(
    subscribeThumbnailConcurrency,
    getThumbnailConcurrencySnapshot,
    getThumbnailConcurrencySnapshot,
  );
  const preview = useSyncExternalStore(
    subscribePreviewConcurrency,
    getPreviewConcurrencySnapshot,
    getPreviewConcurrencySnapshot,
  );
  const folder = useSyncExternalStore(
    subscribeMediaFolderThumbProgress,
    getMediaFolderThumbProgress,
    getMediaFolderThumbProgress,
  );
  return { thumbnail, preview, folder };
};
