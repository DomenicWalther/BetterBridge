/**
 * Limits concurrent `ensure_preview` IPC. Two tiers: selected image (highest) vs
 * background prefetch (lowest). Shares a global pool with `ensure_thumbnail`.
 */

export {
  BACKGROUND_PREVIEW_MAX_CONCURRENT,
  getPreviewConcurrencySnapshot,
  SELECTED_PREVIEW_CAP_COLD,
  subscribePreviewConcurrency,
  withBackgroundPreviewConcurrency,
  withSelectedPreviewConcurrency,
} from "./mediaWorkLimiter";
export type { PreviewConcurrencySnapshot } from "./mediaWorkLimiter";
