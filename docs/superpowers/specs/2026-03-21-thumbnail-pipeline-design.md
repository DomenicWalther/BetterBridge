# Thumbnail pipeline — design spec

**Project:** BetterBridge (Step 3 of approved design)  
**Date:** 2026-03-21  
**Supersedes:** — (first thumbnail spec)

## Context

Steps 1–2 are done: Tauri + React app, `list_directory`, folder tree, and file list filtered by `isImageFilename`. The product design calls for Rust-generated thumbnails under `~/.betterbridge/thumbnails/`, lazy display, and sub-100ms *navigation* feedback (thumbnails may decode off the hot path).

## Approaches considered

| | **A — Minimal on-demand** | **B — Queue + progress events** | **C — Content-addressed cache** |
|--|--|--|--|
| **Summary** | Sync or `spawn_blocking` per `ensure_thumbnail`; invalidate by path+mtime+size | Tokio worker pool; `thumbnail-progress` events to UI | Hash file bytes; dedupe identical files |
| **Effort** | S | M | M–L |
| **Risk** | Low | Medium | Medium |
| **Pros** | Matches v1 scope; simple to test | Great UX for huge folders | Saves disk if duplicates |
| **Cons** | Many parallel calls need UI throttling | More moving parts | Heavy reads for hashing |

**Recommendation:** **Approach A** — on-demand generation with **intersection-based loading** in the UI so only visible (or near-visible) cells call `ensure_thumbnail`. Cache files keyed by `(canonical path, size, mtime)` via SHA-256. **RAW:** try `image::open`; on failure scan for embedded JPEG (common preview) and decode; if still failing, emit a neutral gray placeholder thumbnail so the grid stays usable.

**Completeness:** 8/10 for v1 (full decode pipeline + cache + UI; no SQLite; no progress bar yet).

## Architecture

1. **Rust:** `ensure_thumbnail(source_path) -> absolute_cache_path` (async wrapper around `spawn_blocking`). Writes JPEG under `~/.betterbridge/thumbnails/{sha256}.jpg`. Skip work if cache exists and still valid (same key).
2. **Frontend:** Thumbnail grid; each cell uses `IntersectionObserver` (with root margin) to invoke once when visible. Display via `convertFileSrc` + `<img>`; **asset protocol** scoped to `$HOME/.betterbridge/**`.
3. **Testing:** Rust integration test with a generated tiny PNG/JPEG in a temp dir; Vitest mocks `invoke` + `convertFileSrc` for `list_directory` and `ensure_thumbnail`.

## Out of scope (v1)

- Undo/redo, ratings, export (later steps).
- Full demosaic RAW decode; HEIC may be unsupported on some platforms without extra deps.
- Background prefetch of entire folders.

## Success criteria

- Opening a folder with many images does not block the UI thread (decode in blocking pool).
- Cached revisits are fast (cache hit returns path without re-encode).
- Non-decodable files still get a stable placeholder thumb where possible.

**Status:** Approved for implementation (aligned with `~/.gstack/projects/betterbridge/denen-unknown-design-20260321-211619.md` Step 3).

---

## Verification closure (Step 3)

**Implementation:** Present in-repo (`ensure_thumbnail`, `thumbnail.rs`, `FileList` / `ThumbnailCell`, asset protocol scope). See [2026-03-21-close-step3-verification.md](../plans/2026-03-21-close-step3-verification.md) for the Standard gate checklist.

**Automated verification (2026-03-21):** `cargo test` in `src-tauri` (6 tests) and `bun run test` / `vitest run` at repo root (14 tests) — all passing.

**Cache override:** `BETTERBRIDGE_THUMBNAIL_CACHE` may be set to an absolute directory to redirect the thumbnail cache (default remains `~/.betterbridge/thumbnails/`). Used by unit tests and optional tooling.

**Manual QA:** Pending human run — open a large image folder, scroll (lazy load), revisit folder (cache hit), sample RAW with embedded preview; confirm non-images list without `ensure_thumbnail`; confirm failed decode still shows filename (see `FileList.test.tsx`).
