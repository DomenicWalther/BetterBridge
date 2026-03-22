# Image grid filter, sort, and flags — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22  
**Related:** [perf.mdc](../../../.cursor/rules/perf.mdc) Rule 11 (view index), existing ratings write-behind in `src-tauri/src/ratings.rs`

## Context

`FileList` lists images from `list_directory` and maps the filmstrip over `images` in directory order. Ratings live in `ratingMapRef` (loaded via `get_ratings`). There is no filtered view index yet, no sort controls, no flags, and `FsEntry` does not expose file modification time on the frontend.

This spec adds:

1. **Filter bar** (rating + flag pills) and **sort** (dropdown) above the grid.
2. A **`Vec<usize>` view index** into the stable `imagePaths` array — filter and sort rebuild only the view; the source list is never mutated for these operations.
3. **Flag persistence** in the **same SQLite database** as ratings, using the **same dedicated flush thread** and **write-behind** pattern as stars.
4. **Capture date** sort via a **single batch** `get_capture_dates` invoke when (and only when) that sort is selected, with frontend caching per folder open.
5. **File modified** sort via **`mtime`** added to `list_directory` / `FsEntry` (one stat per entry on folder load — acceptable; no per-sort IPC).

---

## Requirements

### Filter UI

| Control | Behavior |
|--------|----------|
| Rating pills | ★0 … ★5 — **independently** toggleable. **None** active → no rating constraint (all pass). **One or more** active → image passes if its rating is **in** the active set (OR within the rating dimension). Rating **0** means unrated (same as today: map missing or 0). |
| Flag pills | **Pick**, **Reject**, **Unflagged** — same “none = all, some = OR within dimension” rule. |
| Combination | **AND** between dimensions: must satisfy the rating filter **and** the flag filter. |
| Styling | Active pills use the **existing** star / amber accent patterns from the filmstrip where applicable. |

**Flag assignment (so filters are usable):** Users must be able to set **Pick**, **Reject**, or **Unflagged** from the main file view. **Minimum for this feature:** toolbar controls (or equivalent) targeting the **currently selected** image — e.g. **Pick**, **Reject**, **Clear flag** (unflagged). Keyboard-focusable and consistent with other header controls. Per-thumb flag buttons or extra shortcuts may follow later.

### Sort UI

Dropdown options (each option is field + direction):

| Option | Notes |
|--------|--------|
| Filename | A→Z, Z→A — case-insensitive compare on **display name** (`FsEntry.name`). |
| Capture Date | Newest first, oldest first — uses EXIF **DateTimeOriginal** only; see below. |
| File Modified | Newest first, oldest first — uses **`mtime`** from `list_directory`. |
| Rating | Highest first, lowest first — uses `ratingMapRef` (0 = unrated). |

**Capture date (EXIF):**

- Do **not** read EXIF on the Rust side for every file at folder load.
- **Only** when the user selects a **Capture Date** sort, call **`get_capture_dates(paths: string[])`** once (per folder session) to fill a **`captureDateByPathRef: Map<string, number>`** (unix seconds; missing key = **no EXIF**).
- Cache is **per open folder**; clear when `folderPath` changes.
- Sorting uses cached map only; **no `invoke` on filter or other sort changes** after cache is warm.
- Files without DateTimeOriginal: use a **documented sentinel** (e.g. sort to **end** for “newest first” as “unknown”) so order is **deterministic**.

### Data flow & performance

- **Source:** `imagePaths` / `images` remain the canonical full list from `entries`.
- **View:** `viewIndices: number[]` — each entry is an index into `imagePaths` (equivalently `images`). Rebuild in one synchronous pass; target **&lt;16ms** for **2000** images (no async in the hot path except the **initial** capture-date fetch).
- **State:** Filter and sort **preferences** live in **refs**; a single **`filterSortVersion`** (or named counter) **`useState`** triggers re-renders. **No** object-spread for filter state on each interaction.
- **Do not** add filter/sort fields to `ImageEntry` on the Rust side (the Rust `ImageEntry` in perf rules is the long-term shape; this feature stays **frontend view + existing maps**).

### Selection when the view changes

When filter or sort rebuilds the view:

- If **`selectedPath`** is still in the filtered ordered set → **keep it**.
- Else → **`selectedPath = pathFor(viewIndices[0])`** (first visible image).
- **Never** set selection to **`null`** while **`viewIndices.length > 0`** — keyboard navigation must not strand without a focus target.

### Persistence (localStorage)

- Persist filter + sort JSON **keyed by `folderPath`** (the folder currently open), so returning to that folder after navigation or app restart restores the last settings for **that** folder.
- Namespace the key to avoid collisions, e.g. include a constant prefix + stable encoding of `folderPath` (and optionally `libraryRoot` if needed for uniqueness across machines — document the chosen key format in code comments).

### Accessibility

- Filter bar: **Tab** through controls; **Space** toggles pills (and **Enter** for parity where appropriate); **`aria-pressed`** on toggle pills.
- Sort control: native **`<select>`** or an equivalent **keyboard-complete** pattern (listbox + button) — must be operable without a mouse.

### Flags persistence (in scope — dependency)

Filtering by flag is **useless** without durable flags. This feature **includes**:

- **`flag_map`** table in the **same** `ratings.sqlite` file under `{libraryRoot}/.betterbridge/`.
- **Same flush thread** as ratings: extend the existing write-behind pipeline so **one** background thread batches SQLite writes for both **ratings** and **flags** (single multiplexed dirty queue or equivalent — implementation detail; invariant: **one** flush thread, same PRAGMAs, same shutdown/drain on exit).
- **Write-behind** from the UI: optimistic update in a **`flagByPathRef`** (or merged map) + **`pendingFlagWritesRef`** mirroring ratings; **`get_flags`** on folder load must not clobber in-flight writes.
- **Tauri commands:** `get_flags` / `set_flag` (parallel naming and args shape to `get_ratings` / `set_rating`).

**Flag model:**

- **Pick** and **Reject** are stored rows; **Unflagged** means **no row** (or explicit delete on unset), analogous to rating 0 removing a row.
- Serialize flag as a small integer or string in DB; document in migration.

**Do not** use a heavy client-side filter library.

---

## Architecture

### Frontend

- Derive **`viewIndices`** with `useMemo` from: `imagePaths`, `images` (for names, mtime), `filterSortVersion`, `ratingVersion`, flag version, **`mtime` on `FsEntry`**, **`captureDateByPathRef`** contents when sort mode is capture date.
- Filmstrip maps **`viewIndices.map(i => images[i])`** (or equivalent).
- **`useFilmstripKeyboard`** / snapshot: pass **`viewPaths`** derived from `viewIndices` (not the full `imagePaths`) so arrow keys follow the **visible** strip.
- When **`get_capture_dates`** is in flight for the first time, show a lightweight **loading** state for capture-date sort only (optional short “Loading dates…” near sort control); do not block other sorts.

### Rust

- **`list_directory`:** extend `FsEntry` with **`modifiedUnixSecs: Option<u64>`** (or `null` in JSON for directories / stat failure). Use **`metadata().modified()`** (or async-friendly equivalent consistent with project rules — if listing stays sync, `std::fs::metadata` per entry is acceptable for this spec; document **criterion** bench if perf rules require it for touched hot paths).
- **`get_capture_dates`:** `tauri::command` accepting **`paths: Vec<String>`**; implementation uses **`spawn_blocking`** + **`rayon`** over paths to read only **DateTimeOriginal** via **`kamadak-exif`** or **`exif`** crate (pick one; mmap/`std::fs::read` per file inside worker pool). Returns **`HashMap<path, i64>`** or JSON object path → unix seconds; missing paths omitted.
- **Schema:** `CREATE TABLE IF NOT EXISTS flag_map (...)` in **`open_or_create_db`** next to `ratings` init.
- **Flush loop:** extend **`DirtyEntry`** to carry **rating** and/or **flag** writes; batch by `library_root_key` and flush both tables in one transaction per batch where practical.

---

## Out of scope

- Filter/sort state mirrored in Rust `ImageEntry` or folder scan.
- Proactive EXIF read for all files on folder open.
- Settings UI for defaults beyond localStorage restore.

## Success criteria

- Filter + sort rebuild stays interactive on **~2000** images (synchronous path &lt;16ms on representative hardware; measure in dev if needed).
- Keyboard navigation uses **visible** order only; selection never becomes null with visible items.
- Flags survive app restart; flag filter matches persisted data.
- Capture date sort triggers **one** batch read when selected; cache reused until folder change.

## Testing

- **Vitest:** filter combinations (rating OR, flag OR, AND across dimensions), view index order, selection clamping, localStorage round-trip, keyboard snapshot uses view paths.
- **Rust:** `flag_map` migration + flush tests (temp dir); `get_capture_dates` on tiny JPEG with EXIF fixture; `list_directory` exposes mtime for files.

## References

- `src/components/FileList.tsx` — filmstrip, `ratingMapRef`, keyboard snapshot.
- `src-tauri/src/ratings.rs` — DB path, WAL PRAGMAs, flush loop, `get_ratings` / `set_rating`.
- `src/lib/useFilmstripKeyboard.ts` — `imagePaths` consumption.

**Status:** Approved for implementation planning (2026-03-22).
