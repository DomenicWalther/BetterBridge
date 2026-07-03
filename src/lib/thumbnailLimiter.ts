/** Limits concurrent thumbnail generation; shares pool with previews (lower priority). */

export {
  getThumbnailConcurrencySnapshot,
  subscribeThumbnailConcurrency,
  THUMB_LANE_MAX_CONCURRENT,
  THUMBNAIL_MAX_CONCURRENT,
  withThumbnailConcurrency,
} from "./mediaWorkLimiter";
export type { ThumbnailConcurrencySnapshot } from "./mediaWorkLimiter";
