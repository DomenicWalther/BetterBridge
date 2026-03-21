# Step 4 — Star ratings implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add 0–5 star ratings for image files, persisted in `{libraryRoot}/.betterbridge/ratings.sqlite`, with a cached SQLite connection per active library root (see [2026-03-21-step4-star-ratings-design.md](../specs/2026-03-21-step4-star-ratings-design.md)).

**Architecture:** New Rust module opens WAL SQLite under `.betterbridge/`, stores `rel_path` (relative to library root) + `stars` (1–5). Tauri managed state holds `Mutex<Option<(String, Connection)>>` keyed by canonical root string: on each command, if `root_path` differs from cached, close old connection and open the new DB. Commands validate absolute paths with `canonicalize`, require descendant-of-root, and `is_image_filename` matching [isImageFilename.ts](../../../src/lib/isImageFilename.ts). React receives `libraryRoot` from `App`, batches `get_ratings` after `list_directory`, renders star overlay on `FilmstripThumb`.

**Tech Stack:** Tauri 2, `rusqlite` (bundled SQLite), `serde`, React 19, Vitest, existing `tempfile` for Rust tests.

---

## File map

| Role | Path |
|------|------|
| Spec | [docs/superpowers/specs/2026-03-21-step4-star-ratings-design.md](../specs/2026-03-21-step4-star-ratings-design.md) |
| New: ratings DB + commands | `src-tauri/src/ratings.rs` |
| Register module, state, handler | `src-tauri/src/lib.rs` |
| Deps | `src-tauri/Cargo.toml` — add `rusqlite` with `bundled` feature |
| Pass library root | `src/App.tsx` |
| Batch load + star UI | `src/components/FileList.tsx` |
| Tests | `src/components/FileList.test.tsx` |

---

### Task 1: Dependencies and module shell

**Files:**

- Modify: `src-tauri/Cargo.toml`
- Create: `src-tauri/src/ratings.rs` (types, `is_image_filename` mirroring TS extension set, empty stubs)

- [ ] **Step 1: Add `rusqlite`**

```toml
rusqlite = { version = "0.32", features = ["bundled"] }
```

Use `bundled` so CI and dev machines do not require system SQLite.

- [ ] **Step 2: `lib.rs` — `mod ratings;`**

- [ ] **Step 3: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/src/lib.rs src-tauri/src/ratings.rs
git commit -m "chore: add rusqlite and ratings module shell"
```

---

### Task 2: Path helpers + DB schema (Rust, unit-tested)

**Files:**

- Modify: `src-tauri/src/ratings.rs`

- [ ] **Step 1: Implement helpers**

- `fn canonical_root(path: &str) -> Result<PathBuf, String>` — reuse `normalize_user_path` pattern from `lib.rs` (canonicalize non-empty path).
- `fn rel_path_from_root(root: &Path, file: &Path) -> Result<String, String>` — ensure `file` starts with `root`; build relative path with `/` separators (use `pathdiff` crate **only if** needed; prefer manual strip_prefix + `to_string_lossy` + replace `\\` on Windows for consistency with NAS).
- `fn is_image_filename(name: &str) -> bool` — same extension set as [isImageFilename.ts](../../../src/lib/isImageFilename.ts) (duplicate the constant list).

- [ ] **Step 2: Implement `fn open_or_create_db(root: &Path) -> Result<Connection, String>`**

- `CREATE TABLE IF NOT EXISTS ratings` per spec (`rel_path`, `stars` 1–5, `updated_at` ms).
- `PRAGMA journal_mode=WAL;` and `busy_timeout` (e.g. 5000 ms).

- [ ] **Step 3: Unit tests**

- Temp dir: `root/photo/a.jpg`; `rel_path_from_root` yields `photo/a.jpg`.
- Reject `root` outside `/etc/passwd` when file is not under root (use temp paths).
- `assert!(!is_image_filename("x.txt"))`, `assert!(is_image_filename("x.JPG"))`.

Run: `cd src-tauri && cargo test ratings`

Expected: all new tests pass.

- [ ] **Step 4: Commit**

```bash
git add src-tauri/src/ratings.rs
git commit -m "feat(ratings): path helpers and schema"
```

---

### Task 3: Managed connection + `get_ratings` / `set_rating`

**Files:**

- Modify: `src-tauri/src/ratings.rs`
- Modify: `src-tauri/src/lib.rs`

- [ ] **Step 1: `RatingsState`**

```rust
pub struct RatingsState {
    inner: Mutex<Option<(String, Connection)>>,
}
```

Where `String` is **canonical root path** as `String` for comparison.

- [ ] **Step 2: Internal helper** — acquire mutex, compare canonical `root_path` to cached string; if different, `drop` old `Connection` and `open_or_create_db` for the new root; return mutable access to the live `Connection` for the current root.

- [ ] **Step 3: Commands** (sync `#[tauri::command]`; SQLite is sync)

Use serde structs with `#[serde(rename_all = "camelCase")]` for invoke from TS:

- `get_ratings(state: State<'_, RatingsState>, args: GetRatingsArgs) -> Result<Vec<RatingRow>, String>`
  - `GetRatingsArgs { root_path, paths }`
  - For each `paths` entry: canonicalize file; verify under root; `is_image_filename`; skip or error non-images (spec: reject — return error for invalid path).
  - Query `SELECT rel_path, stars FROM ratings WHERE rel_path IN (...)`; return `Vec<{ path: absolute path string, stars: u8 }>` with `#[serde(rename_all = "camelCase")]` on `RatingRow` so frontend gets original absolute paths back.

- `set_rating(state: State<'_, RatingsState>, args: SetRatingArgs) -> Result<(), String>`
  - `SetRatingArgs { root_path, path, stars }` where `stars` is `u8` 0..=5
  - `stars == 0` → `DELETE`; else `INSERT OR REPLACE`

- [ ] **Step 4: `lib.rs`**

- `.manage(RatingsState::default())`
- `.invoke_handler(..., get_ratings, set_rating)`

- [ ] **Step 5: Integration tests** (in `ratings.rs` `#[cfg(test)]` or `lib.rs` tests)

- Temp tree: root + `a.jpg`; `set_rating` stars 3; `get_ratings` returns one row.
- `set_rating` with `stars == 0` removes row.
- Switching `root_path` in second call uses new DB file (different temp root).

Run: `cd src-tauri && cargo test`

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/ratings.rs src-tauri/src/lib.rs
git commit -m "feat(ratings): get_ratings and set_rating with cached connection"
```

---

### Task 4: `App` + `FileList` wiring

**Files:**

- Modify: `src/App.tsx`
- Modify: `src/components/FileList.tsx`

- [ ] **Step 1: `App.tsx`**

- Pass `libraryRoot={rootPath}` to `FileList` only when `rootPath` is non-null; `FileList` can accept `libraryRoot: string | null`.

- [ ] **Step 2: `FileListProps`**

- `folderPath: string | null`
- `libraryRoot: string | null`

- [ ] **Step 3: Load ratings after images are known**

- When `entries` and `libraryRoot` are set, compute `imagePaths` from current image entries; `invoke("get_ratings", { rootPath: libraryRoot, paths: imagePaths })`.
- Store `Record<string, number>` (path → stars). **If `libraryRoot` is null** (should not happen when folder open — but tree can open before root? Actually `rootPath` is always set when user selected folder — `libraryRoot` is same as root when browsing). **If `libraryRoot` is null**, skip ratings calls.

- [ ] **Step 4: `FilmstripThumb`**

- Props: `stars: number` (0–5), `onRate: (stars: number) => void`, `ratingDisabled?: boolean`.
- Overlay row of 5 buttons (or one star bar with `aria-label` each); click star `n` sets `n`; optional: right-click or small “clear” to set 0 — minimal UX: **clicking star `k` sets rating to `k`**; add **sixth affordance** or **click same star again to clear** — pick **click star N sets N**; add separate small “clear” control or **double-click star 1 to clear** — spec allows “implementation plan can choose”; recommend **stars 1–5 clickable; if current rating is N and user clicks N again, set 0** (toggle clear).

- [ ] **Step 5: Optimistic update**

- On success, update local map; on failure, toast or `console.error` and refetch.

Run: `bun run tauri dev` — manual smoke (optional in this task).

- [ ] **Step 6: Commit**

```bash
git add src/App.tsx src/components/FileList.tsx
git commit -m "feat(ui): star ratings on filmstrip"
```

---

### Task 5: Vitest updates

**Files:**

- Modify: `src/components/FileList.test.tsx`

- [ ] **Step 1: Extend `invoke` mock**

- `get_ratings` → return `[]` or `[{ path, stars }]`.
- `set_rating` → no-op resolve.

- [ ] **Step 2: `render(<FileList folderPath="..." libraryRoot="..." />)`**

- All existing tests: pass `libraryRoot` equal to folder path when simulating a library root (e.g. `/tmp` for both `folderPath` and `libraryRoot`).

- [ ] **Step 3: New test**

- After load, `get_ratings` invoked with `rootPath` and image paths.
- Clicking a star calls `set_rating` with expected args.

Run: `bun run test` (or `npm run test`)

- [ ] **Step 4: Commit**

```bash
git add src/components/FileList.test.tsx
git commit -m "test(FileList): ratings invoke and star UI"
```

---

### Task 6: Verification script + manual QA note (optional)

**Files:**

- Create: `scripts/verify-step4.sh` (mirror `verify-step3.sh`: `cargo test` + frontend tests)
- Optional: `docs/superpowers/manual-qa-step4.md` — only if you want a checklist; **do not add** unless user asks (YAGNI).

- [ ] **Step 1: Add `scripts/verify-step4.sh`**

- `cd src-tauri && cargo test`
- Root `bun run test` or `npm run test`

- [ ] **Step 2: Commit**

```bash
git add scripts/verify-step4.sh
git commit -m "chore: add verify-step4 script"
```

---

## Plan review

- **Spec:** [2026-03-21-step4-star-ratings-design.md](../specs/2026-03-21-step4-star-ratings-design.md)
- **This plan:** [2026-03-21-step4-star-ratings.md](./2026-03-21-step4-star-ratings.md)

---

## Execution handoff

Plan complete and saved to `docs/superpowers/plans/2026-03-21-step4-star-ratings.md`. Two execution options:

1. **Subagent-driven (recommended)** — Dispatch a fresh subagent per task, review between tasks, fast iteration.
2. **Inline execution** — Run tasks in this session using executing-plans, batch execution with checkpoints.

**Which approach?**
