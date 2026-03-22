# Thumbnail cache eviction — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22  
**Supersedes:** — (adds policy on top of [2026-03-21-thumbnail-pipeline-design.md](./2026-03-21-thumbnail-pipeline-design.md))

## Context

The app caches **grid thumbnails** (`{key}.jpg`, max edge 256px) and **viewer previews** (`{key}_pvw.jpg`, max edge 1920px) under `~/.betterbridge/thumbnails/` (or `BETTERBRIDGE_THUMBNAIL_CACHE`). Cache keys incorporate path, size, mtime, and algorithm id; **nothing is deleted** when browsing large or high-churn libraries (e.g. studios with 20k+ new images per month). Disk use can grow without bound.

This spec adds **automatic eviction** so total cache size stays within a **default cap of 10 GiB**, without a Settings UI in this iteration.

## Requirements

| Topic | Decision |
|--------|-----------|
| Default cap | **10 GiB** (define as `10 * 1024 * 1024 * 1024` bytes; document base-1024 units in code comments) |
| Policy | **Global byte budget** + **LRU-style eviction** by **last use** (not filesystem `atime` alone) |
| User-facing Settings | **Out of scope** — no sliders, no in-app “Clear cache” in this iteration |
| Env override (no UI) | Optional **`BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES`** (or similar), unset = default cap; mirrors `BETTERBRIDGE_THUMBNAIL_CACHE` for tests and power users |

## Architecture

### Eviction model

- Each **cached file** (grid JPEG, preview JPEG) is **one independent LRU entry**. Thumb and preview for the same source may be evicted at different times; **regeneration on next access** is acceptable and matches existing `ensure_thumbnail` / `ensure_preview` behavior.
- Maintain a **persistent index**: at minimum **relative path under cache root**, **byte size**, **last_accessed** (monotonic timestamp updated on **cache hit** and after **successful write**).
- **Do not** rely solely on filesystem access time: many systems use `relatime` or noatime; explicit metadata is predictable.

### When to evict

- After **adding** a new cache file (or updating bookkeeping for a hit), if **total tracked bytes &gt; cap**, delete **least-recently-used** entries until total **≤ cap** (optionally target **~95%** of cap to reduce thrash; document the chosen threshold).

### Orphans and consistency

- **Index without file:** delete the row when detected.
- **File without index:** **lazy registration** on first hit is acceptable; optional one-time directory scan is **not required** for v1 (may be slow on huge caches).
- **Temp files** (`*.tmp`, etc.): should not accumulate; delete failed or stale temps opportunistically.

### Index storage

- **Recommended:** small **SQLite** database under the cache root or beside it (e.g. `cache_index.sqlite`), one table for entries, indexed for **ORDER BY last_accessed** eviction queries. Aligns with existing SQLite usage patterns elsewhere in the app if present; keeps eviction **O(log n)** and robust.
- **Alternative:** append-only JSON is possible but poor for large entry counts; prefer SQLite for studio-scale file counts over time.

### Threading / concurrency

- Thumbnail work already runs off the UI path (`spawn_blocking`); eviction should **not block** the webview for long. Batch deletes in reasonable chunks if needed; document any lock ordering between index and file deletes.

## Out of scope (this iteration)

- Settings UI, per-library quotas, pure TTL-only eviction, content-addressed deduplication, user-visible “Clear cache.”
- Changing JPEG dimensions or quality (separate cost/quality tradeoff).

## Success criteria

- With a **tiny cap** in tests (temp cache dir + env), adding many distinct images **does not** exceed the cap; **oldest-use** entries disappear first within measurement tolerance.
- After eviction, **opening** an image **still works** (cache miss → regenerate).
- Default production behavior: cache size stays **≤ 10 GiB** under sustained use (subject to race window during concurrent writes; eventual compliance is acceptable if documented).

## Testing

- **Rust:** integration-style tests with temp `BETTERBRIDGE_THUMBNAIL_CACHE` and **very small** `BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES`; generate N distinct tiny images or dummy cache files + index rows; assert total bytes after operations respects cap and LRU order where observable.
- **Regression:** existing thumbnail/preview unit tests remain valid; adjust if cache layout or sidecar DB requires test env cleanup.

## References

- Implementation: `src-tauri/src/thumbnail.rs` (`ensure_thumbnail_sync`, `ensure_preview_sync`, `cache_root`).
- Original pipeline spec: [2026-03-21-thumbnail-pipeline-design.md](./2026-03-21-thumbnail-pipeline-design.md).

**Status:** Approved for implementation planning (2026-03-22).
