# Star ratings (Step 4) — design spec

**Project:** BetterBridge  
**Date:** 2026-03-21  
**Supersedes:** — (first ratings spec)

## Context

Steps 1–3 are done: Tauri + React app, folder tree, image thumbnails with lazy loading and disk cache under `~/.betterbridge/thumbnails/`. Step 4 adds **per-image star ratings** stored **alongside the library** so the same folder opened from a **NAS** by **multiple machines** shares one logical database.

## Requirements (v1)

| Topic | Decision |
|--------|-----------|
| Scale | **0–5 stars**; **0 = unrated** |
| Files | **Image files only** (same notion as thumbnail / `isImageFilename`) |
| Library root | `rootPath` from “Open folder…” (`App.tsx`); **not** each `selectedFolderPath` |
| Storage path | `{rootPath}/.betterbridge/ratings.sqlite` |
| Identity | **Relative path from `rootPath`**, normalized (POSIX `/`, no `..`, canonical) |
| Multi-user | **Last-write-wins** (no merge UI in v1) |
| Connection strategy | **Approach 2:** cached `rusqlite::Connection` per active library root, closed when root changes or app exits |

## Approaches considered

| | **1 — Open DB per invoke** | **2 — Cached connection per root** | **3 — JSON manifest** |
|--|--|--|--|
| **Summary** | Open/close SQLite on each Tauri command | One WAL connection while `rootPath` is stable | Single JSON map under `.betterbridge/` |
| **Effort** | S | S–M | S |
| **Pros** | Minimal state; easy to reason about | Fewer round-trips; snappier repeated edits | Avoids SQLite on some network FS |
| **Cons** | Heavier on slow NAS shares | Must manage lifecycle (switch root, exit) | Whole-file rewrites; poor for concurrency |

**Recommendation (approved):** **Approach 2** — cache a **WAL-mode** SQLite connection for the current `rootPath`. If lifecycle bugs appear on a platform, fall back to opening per invoke without changing the schema or commands.

## Architecture

### Data store

- **Directory:** `{rootPath}/.betterbridge/` (create on first write).
- **Database:** `ratings.sqlite` inside that directory.
- **Table (illustrative):**

```sql
CREATE TABLE IF NOT EXISTS ratings (
  rel_path TEXT PRIMARY KEY,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  updated_at INTEGER NOT NULL
);
```

- **Unrated:** no row for that `rel_path` (UI shows 0 stars).
- **Clear rating:** delete row (equivalent to 0).
- **PRAGMA:** `journal_mode=WAL`; set a modest **`busy_timeout`** to reduce `SQLITE_BUSY` on shared storage (still LWW if two writers overlap).

### Rust

- New module (e.g. `ratings.rs`) responsible for:
  - Opening/caching `Connection` keyed by resolved canonical `rootPath` (Tauri managed state or app-global mutex).
  - `rel_path_from_root(root, absolute_file_path)` with prefix validation; reject paths outside root.
  - Image check: basename must satisfy existing **image filename** rules (same as frontend / thumbnail pipeline).
- **Commands (logical contract):**
  - **`get_ratings`** — `root_path`, list of **absolute** paths → returns `(absolute_path, stars)` for paths under root that have rows (callers treat missing as 0).
  - **`set_rating`** — `root_path`, **absolute** path, `stars` in `0..=5`; `0` deletes the row; `1..=5` upserts.

Using **absolute paths in the API** keeps the frontend simple (paths from `list_directory` / `FsEntry`) and centralizes normalization in Rust.

### Frontend

- **`App.tsx`:** pass **`libraryRoot={rootPath}`** into `FileList` (name can match codebase conventions).
- **`FileList`:** when displaying image rows, batch-load ratings for current entries (one invoke per folder refresh, or when path list changes).
- **`FilmstripThumb` (or sibling):** overlay **five stars**; clicking star **n** sets rating to **n**; unrated shows empty stars; optional small affordance to clear (e.g. same star again or explicit clear — implementation plan can choose minimal UX).
- **Out of scope v1:** sort/filter by stars, keyboard shortcuts, undo/redo, export.

### Errors and NAS

- If the DB cannot be opened or written (permissions, path errors), **degrade gracefully**: file list and thumbnails still work; rating UI disabled or no-op with a **non-blocking** message.
- **Document** in README or manual QA: SQLite on **SMB/NFS** can be unreliable depending on server/client settings; v1 does not auto-migrate to another store.

## Testing

- **Rust:** temp dir as `rootPath`; create `.betterbridge/`; set/get/delete; verify `rel_path` normalization and “outside root” rejection.
- **Frontend:** Vitest mocks for `get_ratings` / `set_rating`; UI states for rated vs unrated and error path.

## Success criteria

- Ratings persist across app restarts for the same `rootPath` on disk.
- Two machines opening the same NAS root see the same stars (same relative paths; LWW if they edit simultaneously).
- Non-image entries never receive rating rows from the app.

## Status

Approved for implementation (brainstorming session 2026-03-21): **Approach 2** (cached SQLite per library root).
