# Image grid filter, sort, and flags — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add rating + flag filter pills, sort dropdown (filename, capture date, modified date, rating), a `Vec<usize>` view index over `imagePaths`, persisted per-folder UI state, batch EXIF capture dates on demand, `mtime` in `list_directory`, and SQLite-backed flags with the same write-behind flush thread as ratings.

**Architecture:** Frontend keeps canonical `imagePaths`/`images` from `entries`; rebuilds `viewIndices` synchronously from refs + version bumps. Flags and ratings use ref maps + `get_*` on folder open. Rust extends `ratings.sqlite` with `flag_map`, multiplexes dirty items into the existing flush loop, adds `get_capture_dates` (rayon + exif read in `spawn_blocking`), and adds `modifiedUnixSecs` to `FsEntry`.

**Tech stack:** React 19, TypeScript, Vitest, Tauri 2, rusqlite, crossbeam-channel, rayon, `exif` or `kamadak-exif` (pick one and lock in `Cargo.toml`).

**Spec:** [../specs/2026-03-22-image-grid-filter-sort-design.md](../specs/2026-03-22-image-grid-filter-sort-design.md)

---

## File map

| File | Role |
|------|------|
| `src-tauri/src/ratings.rs` | `flag_map` schema init; multiplex `DirtyItem` queue; `get_flags` / `set_flag_inner`; extend flush batching for flags; keep single thread |
| `src-tauri/src/lib.rs` | `FsEntry` + `list_directory` mtime; `get_capture_dates` command; register new handlers; tests for list_directory |
| `src-tauri/Cargo.toml` | Add EXIF crate |
| `src-tauri/permissions/*.toml` + `capabilities/default.json` | Allow new commands |
| `src/types.ts` | `FsEntry` extended; export `Flag` type |
| `src/lib/fileListView.ts` (new) | Pure helpers: build `viewIndices`, filter/sort key compare, localStorage key + (de)serialize |
| `src/lib/fileListView.test.ts` (new) | Filter/sort/selection edge cases |
| `src/lib/useFilmstripKeyboard.ts` | Consume **view** paths from snapshot (contract unchanged; caller passes view) |
| `src/components/FileList.tsx` | Filter bar, sort `<select>`, refs, `viewIndices`, flag UI, `get_capture_dates` effect, persistence, selection clamp |
| `src/components/FileList.test.tsx` | Adjust mocks for new invokes |

---

### Task 1: Rust — `flag_map` + multiplexed flush + `get_flags` / `set_flag`

**Files:**
- Modify: `src-tauri/src/ratings.rs`
- Modify: `src-tauri/src/lib.rs` (register `get_flags`, `set_flag`)
- Create: `src-tauri/permissions/flags.toml` (or extend `ratings.toml` if preferred)
- Modify: `src-tauri/capabilities/default.json`

- [ ] **Step 1: Schema** — In `open_or_create_db`, add `CREATE TABLE IF NOT EXISTS flag_map ( rel_path TEXT PRIMARY KEY NOT NULL, flag INTEGER NOT NULL, updated_at INTEGER NOT NULL )` with a CHECK or enum mapping (e.g. 1=pick, 2=reject). Document integer values in a Rust `enum` with `Serialize`.

- [ ] **Step 2: Dirty queue** — Replace `DirtyEntry = (String, String, u8)` with an enum e.g. `DirtyItem::Rating { root_key, rel, stars }` and `DirtyItem::Flag { root_key, rel, flag }` (flag as `u8` or enum). Update `ratings_flush_loop` to partition batches and call `flush_one_root_batch_ratings` + `flush_one_root_batch_flags` (flags: DELETE when unflagged, else UPSERT).

- [ ] **Step 3: Commands** — Implement `get_flags_inner` / `set_flag_inner` mirroring `get_ratings_inner` / `set_rating_inner` (same path validation, `rel_path`, image extension check). `set_flag` enqueues `DirtyItem::Flag`. Export `get_flags`, `set_flag` as `#[tauri::command]`.

- [ ] **Step 4: Tests** — Add Rust tests: set flag → wait_for_flush → read back from DB file on disk (reuse patterns in existing `ratings` tests).

- [ ] **Step 5: Permissions** — Wire `allow-get-flags` / `allow-set-flag` in capabilities.

- [ ] **Step 6: Commit** — `feat(ratings): add flag_map and write-behind flags`

---

### Task 2: Rust — `list_directory` + `FsEntry.modifiedUnixSecs`

**Files:**
- Modify: `src-tauri/src/lib.rs`
- Modify: `src/types.ts`

- [ ] **Step 1:** Add `modified_unix_secs: Option<u64>` to `FsEntry` (serde camelCase → `modifiedUnixSecs`). For each non-directory entry, `std::fs::metadata(&path).ok().and_then(|m| m.modified().ok())` → duration since UNIX epoch seconds. Directories: `None`.

- [ ] **Step 2:** Update `list_directory` unit tests to assert `Some` for files.

- [ ] **Step 3:** Run `cargo test -p betterbridge`

- [ ] **Step 4:** Commit — `feat: expose file mtime in list_directory`

---

### Task 3: Rust — `get_capture_dates`

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/lib.rs`
- Create: `src-tauri/permissions/capture-dates.toml` (or single toml)

- [ ] **Step 1:** Add dependency (`exif` or `kamadak-exif`).

- [ ] **Step 2:** Implement `get_capture_dates(paths: Vec<String>) -> Result<HashMap<String, i64>, String>`:
  - Validate paths under a common parent if spec requires, or validate each path exists and is image (reuse extension list from ratings or share helper).
  - `spawn_blocking` + `rayon` `par_iter` over paths: read file, parse EXIF, read **DateTimeOriginal** only, convert to unix secs; skip missing tag.
  - Return map (only entries with a date).

- [ ] **Step 3:** Unit/integration test with a tiny JPEG fixture in `src-tauri/tests/` or temp file with known EXIF (or skip EXIF if too heavy — use optional test asset).

- [ ] **Step 4:** Register command + capability.

- [ ] **Step 5:** `cargo test` + commit — `feat: get_capture_dates batch EXIF`

---

### Task 4: Frontend — types + pure view helpers + tests

**Files:**
- Create: `src/lib/fileListView.ts`
- Create: `src/lib/fileListView.test.ts`
- Modify: `src/types.ts`

- [ ] **Step 1:** Extend `FsEntry` with optional `modifiedUnixSecs?: number | null`.

- [ ] **Step 2:** Define `Flag` = `'pick' | 'reject' | 'unflagged'` and filter-set types (bitsets or `Set<number>` for ratings — document).

- [ ] **Step 3:** Implement `buildViewIndices(args)` pure function: inputs = full `images`/`imagePaths`, rating map getter, flag map getter, filter ref state, sort mode, optional capture map, **deterministic** missing-EXIF ordering.

- [ ] **Step 4:** Implement `resolveSelectionAfterViewChange(selectedPath, viewPaths): string | null` — **never null** if `viewPaths.length > 0` (per spec).

- [ ] **Step 5:** Vitest tests for AND/OR rules, sort orders, selection resolution.

- [ ] **Step 6:** Commit — `feat: fileListView helpers for filter and sort`

---

### Task 5: Frontend — `FileList` integration

**Files:**
- Modify: `src/components/FileList.tsx`
- Modify: `src/lib/useFilmstripKeyboard.ts` (only if snapshot type needs `viewImagePaths` field name — prefer **caller** passes view paths into existing `imagePaths` field to avoid churn)

- [ ] **Step 1:** Add `flagMapRef`, `flagVersion`, `pendingFlagWritesRef`; load `get_flags` on folder open (mirror ratings effect); `applyFlag` write-behind calling `set_flag`.

- [ ] **Step 2:** Add filter/sort **refs** + `filterSortVersion`; **debounced** `localStorage` write (e.g. 150ms) keyed by `folderPath`.

- [ ] **Step 3:** On mount/folder open, read localStorage and apply to refs + bump version.

- [ ] **Step 4:** `useMemo` → `viewIndices` → `viewPaths` / `viewImages`; render filmstrip from **view**; pass **view** paths to `keyboardSnapshotRef`.

- [ ] **Step 5:** When sort selects capture date: if cache empty for current folder, `invoke('get_capture_dates', { paths: imagePaths })` once; store in ref; bump version; ignore stale if `folderPath` changes.

- [ ] **Step 6:** `useEffect` to clamp selection when `viewPaths` / filters change.

- [ ] **Step 7:** Add filter bar UI (pills + `aria-pressed` + keyboard) and sort `<select>`.

- [ ] **Step 8:** Add **flag assignment** toolbar for the **selected** image: **Pick**, **Reject**, **Clear flag** (write-behind via `set_flag`), placed near the filter bar — keyboard-focusable.

- [ ] **Step 9:** Run `npm run test` and `npm run build`

- [ ] **Step 10:** Commit — `feat: filter sort and flags in FileList`

---

### Task 6: Integration tests + polish

**Files:**
- Modify: `src/components/FileList.test.tsx`

- [ ] **Step 1:** Mock `get_flags`, `set_flag`, `get_capture_dates`; assert filmstrip call count / order when filters apply.

- [ ] **Step 2:** Manual QA checklist in PR description (optional).

- [ ] **Step 3:** Final commit if fixes needed — `test: FileList filter/sort coverage`

---

## Plan review loop

After implementation, self-check against [2026-03-22-image-grid-filter-sort-design.md](../specs/2026-03-22-image-grid-filter-sort-design.md). If a `plan-document-reviewer` subagent is available in your environment, run it once with paths to this plan and the spec; otherwise human review is sufficient.

## Execution handoff

**Plan complete and saved to `docs/superpowers/plans/2026-03-22-image-grid-filter-sort.md`. Two execution options:**

**1. Subagent-Driven (recommended)** — Dispatch a fresh subagent per task, review between tasks, fast iteration.

**2. Inline Execution** — Execute tasks in this session using executing-plans, batch execution with checkpoints.

**Which approach?**
