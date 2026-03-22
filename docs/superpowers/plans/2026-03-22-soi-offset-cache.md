# SOI offset cache (camera Model) — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a session-only, model-keyed in-memory cache so repeat RAWs from the same camera body avoid scanning **`RAW_EMBED_SCAN_BYTES`** (32 MiB) for SOI discovery, with transparent fallback and a test that asserts **`read_len < RAW_EMBED_SCAN_BYTES`** after warm-up.

**Architecture:** Phase 1 reads **64 KiB** and parses **EXIF Model (0x0110)** via **`kamadak-exif`**. Phase 2 uses **`DashMap<String, SoiCacheEntry>`** (`soi_offset`, **`jpeg_len`**) behind **`OnceLock`**. Cache hit: **`File`** read of **`window_start..window_start+read_len`** only, then decode via a shared **`&[u8]`** helper factored from **`decode_embedded_jpeg_at_offset`** ( **`JPEG_TRY_LENS`** unchanged ). Miss or failure: existing **`mmap`** + **`best_embedded_jpeg_offset`** + decode; on success, **`insert`** when model exists and **`embedded_jpeg_byte_len_from_offset`** is **`Some`**.

**Tech stack:** Rust 2021, **`dashmap` 6**, **`kamadak-exif` 0.5**, existing **`memmap2`**, **`turbojpeg`**, **`memchr`**.

**Spec:** [docs/superpowers/specs/2026-03-22-soi-offset-cache-design.md](../specs/2026-03-22-soi-offset-cache-design.md)

---

## File structure

| File | Role |
|------|------|
| `src-tauri/Cargo.toml` | Add **`dashmap`**, **`kamadak-exif`** only |
| `src-tauri/src/thumbnail.rs` | EXIF prefix read, cache, fast path, refactor decode to **`&[u8]`**, logging, **`#[cfg(test)]`** read counter + tests |

**Do not modify:** `JPEG_TRY_LENS` array contents or inner loop structure beyond delegating to a slice-based function; `ratings.rs`, `thumbnail_cache_index.rs`, `lib.rs`, frontend; disk-cache **`dest.is_file()`** fast path.

---

### Task 1: Dependencies

**Files:**
- Modify: `src-tauri/Cargo.toml`

- [ ] **Step 1:** Under `[dependencies]`, add:

```toml
dashmap = "6"
kamadak-exif = "0.5"
```

- [ ] **Step 2:** Verify lockfile updates

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo check`
Expected: **Finished** `dev` profile; no new warnings that block CI (fix unused imports after code lands).

- [ ] **Step 3:** Commit

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock
git commit -m "chore(tauri): add dashmap and kamadak-exif for SOI cache"
```

---

### Task 2: Constants, cache type, EXIF Model helper

**Files:**
- Modify: `src-tauri/src/thumbnail.rs`

- [ ] **Step 1:** Add imports: `std::sync::OnceLock`, `dashmap::DashMap`, and **`kamadak-exif`** types needed for reading from a **`Cursor`** / byte slice (follow crate docs for **`Reader::new`** + field access for tag **0x0110** / **`Tag::Model`** if available).

- [ ] **Step 2:** Add **`const EXIF_PREFIX_BYTES: usize = 64 * 1024`**.

- [ ] **Step 3:** Define **`#[derive(Clone, Copy)] struct SoiCacheEntry { soi_offset: usize, jpeg_len: usize }`**.

- [ ] **Step 4:** Add **`static SOI_MODEL_CACHE: OnceLock<DashMap<String, SoiCacheEntry>>`** and a small **`fn soi_model_cache() -> &'static DashMap<String, SoiCacheEntry>`** that initializes on first use.

- [ ] **Step 5:** Implement **`fn exif_model_from_prefix(prefix: &[u8]) -> Option<String>`** that returns **`None`** on any parse failure; normalize to the exact string the library returns (spec: cache key is exact Model string).

Run: `cargo test -p betterbridge thumbnail::tests::` (or full `cargo test` in `src-tauri`) — may still pass without new tests until Task 6.

- [ ] **Step 6:** Commit

```bash
git add src-tauri/src/thumbnail.rs
git commit -m "feat(thumbnails): add SOI model cache types and EXIF prefix parser"
```

---

### Task 3: Slice-based decode (refactor, no behavior change)

**Files:**
- Modify: `src-tauri/src/thumbnail.rs`

- [ ] **Step 1:** Add **`fn suffix_slice(data: &[u8], start: usize, max_len: usize) -> Option<&[u8]>`** mirroring **`mmap_suffix_slice`** (same bounds logic).

- [ ] **Step 2:** Add **`fn jpeg_dims_at_offset_in_buffer(data: &[u8], prefix_len: usize, offset: usize) -> Option<(u32, u32)>`** by copying the body of **`jpeg_dims_at_offset`** but using **`data`** + **`suffix_slice(data, ...)`** instead of **`mmap`**. Keep the **`JPEG_TRY_LENS`** loop body identical (same **`continue` / `break`** behavior).

- [ ] **Step 3:** Replace **`decode_embedded_jpeg_at_offset`** body with a call to **`decode_embedded_jpeg_at_offset_bytes(data: &[u8], prefix_len: usize, offset: usize, pick_scale: ...)`** that contains the current loop and suffix/image fallback. **`decode_embedded_jpeg_at_offset(mmap, ...)`** becomes a one-line wrapper: **`decode_embedded_jpeg_at_offset_bytes(&mmap[..], prefix_len, offset, pick_scale)`**.

- [ ] **Step 4:** Run existing tests — must be green.

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo test`
Expected: all tests **ok**.

- [ ] **Step 5:** Commit

```bash
git add src-tauri/src/thumbnail.rs
git commit -m "refactor(thumbnails): decode embedded JPEG from byte slice for reuse"
```

---

### Task 4: `#[cfg(test)]` read-byte accounting

**Files:**
- Modify: `src-tauri/src/thumbnail.rs`

- [ ] **Step 1:** Add **`#[cfg(test)] use std::sync::atomic::AtomicU64`** (or **`usize`**) and **`static RAW_EMBED_TEST_BYTES_READ: AtomicU64`** plus **`fn raw_embed_test_reset_read_counter()`** and **`fn raw_embed_test_add_read(n: usize)`**.

- [ ] **Step 2:** In production code paths that implement the spec, call **`raw_embed_test_add_read`** only inside **`#[cfg(test)]`** blocks (e.g. **`#[cfg(test)] { ... }`** after a read, or a **`#[cfg(test)] #[inline(always)] fn ...`** wrapper) so **release** builds have **zero** overhead.

- [ ] **Step 3:** Define accounting rules (implement consistently):
  - **EXIF prefix read:** add actual bytes read (≤ **64 KiB**).
  - **Legacy embedded path:** when using **`mmap`**, add **`mmap_prefix_len(mmap, RAW_EMBED_SCAN_BYTES)`** once per attempt (matches logical scan cap).
  - **Fast path window read:** add **`read_len`** actually read from **`File`**.

Document these rules in a one-line comment above the counter.

Run: `cargo test` — unchanged behavior, counter unused until Task 6.

- [ ] **Step 4:** Commit

```bash
git add src-tauri/src/thumbnail.rs
git commit -m "test(thumbnails): add test-only RAW embed read byte counter"
```

---

### Task 5: Wire `try_embedded_jpeg_best_debug` — phases, cache, fallback

**Files:**
- Modify: `src-tauri/src/thumbnail.rs`

- [ ] **Step 1:** Replace **`try_embedded_jpeg_best_debug`** flow for **`is_raw_file(path)`** only (keep non-RAW behavior as today: existing mmap path). Pseudocode:

```text
metadata for file_len
read first EXIF_PREFIX_BYTES into Vec (or stack buffer 64K)
raw_embed_test_add_read(actual_len) [test only]
model = exif_model_from_prefix(&buf)

if let Some(ref m) = model {
  if let Some(entry) = SOI_MODEL_CACHE.get(m) {
    compute window_start, read_len per spec
    read_exact range into window_buf
    raw_embed_test_add_read(read_len) [test only]
    soi_in_buf = entry.soi_offset - window_start
    if decode_embedded_jpeg_at_offset_bytes(&window_buf, window_buf.len(), soi_in_buf, pick_scale).is_some() {
      eprintln hit log
      return Some(...)
    }
    cache.remove(m)
    eprintln? (optional) — spec: miss only when no entry; invalidation is silent fallthrough
  } else {
    eprintln miss log for model
  }
}

// Legacy path (unchanged algorithm)
mmap = mmap_file(path)?
prefix_len = mmap_prefix_len(&mmap, RAW_EMBED_SCAN_BYTES)
raw_embed_test_add_read(prefix_len) [test only]
offset = best_embedded_jpeg_offset(&mmap, prefix_len)?
result = decode_embedded_jpeg_at_offset(&mmap, prefix_len, offset, pick_scale)?

if let Some(ref m) = model {
  if let Some(jpeg_len) = embedded_jpeg_byte_len_from_offset(&mmap, offset) {
    SOI_MODEL_CACHE.insert(m.clone(), SoiCacheEntry { soi_offset: offset, jpeg_len });
  }
}
return result
```

- [ ] **Step 2:** Add **`eprintln!`** lines exactly as spec: **`[soi_cache] hit model=… offset=…`**, **`[soi_cache] miss model=…`** (miss = model present, no entry — per earlier design).

- [ ] **Step 3:** Edge cases: **`read_len == 0`**, **`soi_in_buf` out of range**, **`window_start + read_len > file_len`** clamp — return **`None`** from fast path and fall through.

Run: `cargo test`

- [ ] **Step 4:** Commit

```bash
git add src-tauri/src/thumbnail.rs
git commit -m "feat(thumbnails): add model-keyed SOI cache fast path for RAW"
```

---

### Task 6: Tests — correctness + performance assertion

**Files:**
- Modify: `src-tauri/src/thumbnail.rs` (`mod tests`)

- [ ] **Step 1:** Build **minimal** binary fixtures under **`tempfile`**: two **`.cr2`** (or other **`is_raw_file`** ext) files sharing the same synthetic **Model** in the first **64 KiB** (may require crafting a small TIFF/EXIF header with tag **0x0110** — use **`kamadak-exif`** or hex fixture from a known-good minimal buffer). Embed two JPEGs (small + large) at the **same offsets** in both files so **`best_embedded_jpeg_offset`** is stable; vary padding so files differ but geometry matches.

  - If crafting EXIF is too heavy, alternative accepted by spec: embed a **minimal EXIF block** in the prefix using a short hex **template** + UTF-8 model string aligned to IFD rules — document in test comment.

- [ ] **Step 2:** **Correctness:** `ensure_thumbnail_sync` (or direct **`try_embedded_jpeg_best`**) on file A warms cache; file B decodes to same largest dimensions expectation as today.

- [ ] **Step 3:** **Performance:** `raw_embed_test_reset_read_counter()` → decode A → record **`bytes_after_a`** → reset → decode B → **`bytes_after_b`**. Assert **`bytes_after_b < RAW_EMBED_SCAN_BYTES`** (and ideally **`bytes_after_b < bytes_after_a`** if A used legacy prefix accounting).

- [ ] **Step 4:** Run tests

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo test`
Expected: all **ok**, including new test.

- [ ] **Step 5:** Commit

```bash
git add src-tauri/src/thumbnail.rs
git commit -m "test(thumbnails): assert SOI cache reduces RAW embed read bytes"
```

---

### Task 7: Final verification

- [ ] **Step 1:** `cargo clippy -p betterbridge --all-targets` (if project uses clippy in CI)

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo clippy -p betterbridge --all-targets 2>&1`
Expected: no new errors.

- [ ] **Step 2:** Full test suite

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo test`
Expected: all tests pass.

---

## References

- Spec: [2026-03-22-soi-offset-cache-design.md](../specs/2026-03-22-soi-offset-cache-design.md)
- `kamadak-exif`: use Context7 / crate docs for **`Reader`** + **`Tag`** API on a byte slice.

**Status:** Ready for implementation.
