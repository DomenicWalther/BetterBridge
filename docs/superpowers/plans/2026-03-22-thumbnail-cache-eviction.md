# Thumbnail cache LRU eviction — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bound on-disk thumbnail/preview cache to a **10 GiB** default with **LRU eviction** backed by a **SQLite index**, without a Settings UI.

**Architecture:** Add `cache_index.sqlite` under the same directory as cached JPEGs (`cache_root()` from `thumbnail.rs`). Each cached file is one row (`rel_path`, `size_bytes`, `last_access_unix`). On **hit** and after **successful write**, update bookkeeping and run eviction if **total tracked bytes** exceed the cap (evict **oldest `last_access`** until at or below **~95%** of cap). Serialize index + eviction with a **process-wide mutex** so concurrent `spawn_blocking` thumbnail jobs do not corrupt SQLite. Reuse existing **`rusqlite`** (`bundled`) and patterns from `ratings.rs` (WAL, `busy_timeout`).

**Tech Stack:** Rust 2021, Tauri 2, `rusqlite`, existing `thumbnail.rs` / `ensure_thumbnail` / `ensure_preview` commands.

**Spec:** [2026-03-22-thumbnail-cache-eviction-design.md](../specs/2026-03-22-thumbnail-cache-eviction-design.md)

---

## File map

| File | Role |
|------|------|
| `src-tauri/src/thumbnail_cache_index.rs` (new) | Open DB, schema migration, upsert/touch, total bytes query, LRU eviction deletes (files + rows) |
| `src-tauri/src/thumbnail.rs` | Call index on hit/miss after write; constants for cap + env; wire eviction after writes |
| `src-tauri/src/lib.rs` | `mod thumbnail_cache_index;` (or re-export only from `thumbnail` — prefer explicit `mod` next to `thumbnail`) |
| `src-tauri/Cargo.toml` | No new deps if `rusqlite` suffices |

---

### Task 1: Index module — schema and helpers

**Files:**
- Create: `src-tauri/src/thumbnail_cache_index.rs`
- Modify: `src-tauri/src/lib.rs` (add `mod thumbnail_cache_index;`)

- [ ] **Step 1: Add module with DB open + migrate**

Create `open_index(cache_root: &Path) -> Result<Connection, String>`:

- Path: `cache_root.join("cache_index.sqlite")`.
- `PRAGMA journal_mode=WAL`, `busy_timeout` (e.g. 5s) like `ratings.rs` `open_or_create_db`.
- Table `cache_entries`: `rel_path TEXT PRIMARY KEY`, `size_bytes INTEGER NOT NULL`, `last_access_unix INTEGER NOT NULL` (use seconds or millis consistently; document in comment).
- Index on `last_access_unix` for eviction queries (optional if PK scans are enough; prefer index for `ORDER BY last_access_unix ASC`).

- [ ] **Step 2: Helpers**

  - `rel_path_for_abs(cache_root, abs_dest) -> String` — strip prefix, normalize separators to `/`, error if not under root.
  - `upsert_after_write(conn, cache_root, abs_path)` — stat file size, `INSERT ... ON CONFLICT DO UPDATE` set `last_access_unix = now`.
  - `touch_hit(conn, cache_root, abs_path)` — if row missing (legacy file), `upsert` from stat; else update `last_access_unix` only.
  - `delete_row(conn, rel_path)` for internal use.

- [ ] **Step 3: `cargo check`**

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo check`  
Expected: success (module may be `dead_code` until Task 2 — allow `#[allow(dead_code)]` temporarily or jump to Task 2 in same PR).

---

### Task 2: Eviction

**Files:**
- Modify: `src-tauri/src/thumbnail_cache_index.rs`

- [ ] **Step 1: Cap resolution**

```rust
const DEFAULT_MAX_CACHE_BYTES: u64 = 10 * 1024 * 1024 * 1024;

fn max_cache_bytes() -> u64 {
    // Parse BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES; empty/unset -> DEFAULT_MAX_CACHE_BYTES
}
```

- [ ] **Step 2: Total bytes**

`SELECT COALESCE(SUM(size_bytes), 0) FROM cache_entries`

- [ ] **Step 3: Eviction loop**

While `total > max_bytes` (or `> (max_bytes * 95 / 100)` if using target band — match spec: evict until `≤ cap` or `≤ 95%` of cap; **pick one rule and document** in code):

1. `SELECT rel_path FROM cache_entries ORDER BY last_access_unix ASC LIMIT 1` (or batch N rows).
2. `fs::remove_file(cache_root.join(rel_path))` — ignore `NotFound` (stale row).
3. `DELETE FROM cache_entries WHERE rel_path = ?`.
4. Recompute total or decrement by `size_bytes`.

Stop when under threshold. Cap **zero** in tests should evict everything except possibly the row being written — define ordering: **after** registering the new file, evict LRU **including** ability to evict older entries first.

- [ ] **Step 4: Unit tests in `thumbnail_cache_index.rs`**

With `tempfile::TempDir`, set `BETTERBRIDGE_THUMBNAIL_CACHE` to temp (tests must follow existing env guard pattern from `thumbnail.rs` tests if variables conflict — use a **dedicated mutex** for env + index tests or run eviction tests only inside `thumbnail.rs` integration style).

Minimal test: create dummy files `a.jpg`, `b.jpg`, register both with different `last_access_unix`, set max cap to fit only one, run eviction, assert remaining file is the **more recently touched** one.

---

### Task 3: Integrate with `ensure_thumbnail_sync_impl` / `ensure_preview_sync_impl`

**Files:**
- Modify: `src-tauri/src/thumbnail.rs`

- [ ] **Step 1: Global mutex for index operations**

`static CACHE_INDEX_MUTEX: Mutex<()> = Mutex::new(());` (or `std::sync::OnceLock` + mutex — keep **one** mutex for all index + eviction under current `cache_root()`).

Inside `ensure_*_sync_impl`:

1. Resolve `root = cache_root()?`, `dest` path.
2. **If `dest.is_file()` (hit):** lock mutex → open index → `touch_hit` → `evict_if_needed` → unlock → return `dest` string (eviction runs even on hit if over cap — spec: after hit **or** write).
3. **If miss:** existing generate + `rename` → lock mutex → open index → `upsert_after_write` → `evict_if_needed` → unlock.

- [ ] **Step 2: Stale row handling**

If `dest.is_file()` is false but an index row exists (shouldn’t happen often), delete row and proceed to generate (mirror **orphan row** rule).

- [ ] **Step 3: Do not index `*.tmp` files**

Only finalize paths ending in `.jpg` / `_pvw.jpg` as today.

- [ ] **Step 4: Run Rust tests**

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo test`  
Expected: all pass including new eviction tests.

---

### Task 4: End-to-end eviction test via public API

**Files:**
- Modify: `src-tauri/src/thumbnail.rs` (`#[cfg(test)]`)

- [ ] **Step 1: Test with tiny cap**

Set env: `BETTERBRIDGE_THUMBNAIL_CACHE` = temp dir, `BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES` = small (e.g. 50_000).

- [ ] **Step 2: Generate N distinct PNGs** (different paths), call `ensure_thumbnail_sync` for each in order.

- [ ] **Step 3: Assert** sum of `*.jpg` file sizes in cache root (excluding `cache_index.sqlite`) **≤ cap** and **earlier** images are gone when N is large enough (or count files ≤ expected).

- [ ] **Step 4: Assert** last-generated image still retrievable (hit or regen).

---

### Task 5: Docs and commit

**Files:**
- Modify: `docs/superpowers/specs/2026-03-21-thumbnail-pipeline-design.md` (add **one** cross-link paragraph to eviction spec) — optional if you prefer spec-only references.

- [ ] **Step 1: Mention env var** in `thumbnail.rs` module doc at top (`BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES`).

- [ ] **Step 2: Commit**

```bash
git add src-tauri/src/thumbnail_cache_index.rs src-tauri/src/thumbnail.rs src-tauri/src/lib.rs
git commit -m "feat(thumbnails): LRU eviction with SQLite index and 10 GiB default cap"
```

---

## Verification commands (full gate)

```bash
cd /home/denen/Programming/betterbridge/src-tauri && cargo test
cd /home/denen/Programming/betterbridge && bun run test
```

Expected: Rust + frontend tests green; no change to TS unless types/IPC contract changes (none expected).

---

## Risks / notes for implementer

- **Concurrency:** Single mutex serializes eviction + index updates; thumbnail generation still parallel across **different** mutex sections only if you shrink critical section — v1 keep mutex around **open + touch + evict** only (not around JPEG encode).
- **Pre-existing cache:** Files without rows get a row on **next hit**; unregistered old files can still use disk until touched — acceptable per spec v1.
- **DB file size:** Negligible vs JPEGs; no vacuum requirement for v1.

---

**Plan complete.**
