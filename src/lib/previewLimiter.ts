/**
 * Limits concurrent `ensure_preview` IPC. Two tiers: selected image (highest) vs
 * background prefetch (lowest). Shares a global pool with `ensure_thumbnail`.
 */

export {
  getPreviewConcurrencySnapshot,
  subscribePreviewConcurrency,
  withBackgroundPreviewConcurrency,
  withSelectedPreviewConcurrency,
} from "./mediaWorkLimiter";
export type { PreviewConcurrencySnapshot } from "./mediaWorkLimiter";
