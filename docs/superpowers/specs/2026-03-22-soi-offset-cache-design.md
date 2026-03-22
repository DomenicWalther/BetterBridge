# Camera-model SOI offset cache — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22  
**Supersedes:** — (extends embedded-JPEG behavior in [2026-03-21-thumbnail-pipeline-design.md](./2026-03-21-thumbnail-pipeline-design.md))

## Context

`src-tauri/src/thumbnail.rs` locates embedded JPEGs in RAW containers by scanning up to **`RAW_EMBED_SCAN_BYTES`** (32 MiB) of each file for **SOI** markers (`FF D8`), then picking the largest preview by header area. On slow storage (USB, NAS), mapping and scanning that prefix wastes I/O for bodies where the winning SOI offset is effectively stable.

## Problem

The hot path **logically** reads up to 32 MiB per RAW (via `mmap_prefix_len` and `best_embedded_jpeg_offset` over the prefix). For repeated files from the **same camera model**, that work is redundant after the first successful decode.

## Solution (two phases)

### Phase 1 — EXIF model extraction (first 64 KB only)

- Read **at most 65 536 bytes** from the start of the file.
- Extract the camera **Model** string from EXIF tag **0x0110** (Model).
- Use **`kamadak-exif`** (or equivalent minimal EXIF parsing — **not** a full RAW processor).
- If model extraction fails, **fall through** to Phase 2 legacy path with **no** model-based optimization.

### Phase 2 — SOI offset + JPEG length cache

- Maintain a **global** `DashMap<String, SoiCacheEntry>` keyed by the **exact** EXIF Model string (e.g. `Canon EOS R5`).
- **`SoiCacheEntry`** stores:
  - **`soi_offset: usize`** — byte offset of the winning embedded JPEG SOI in the file.
  - **`jpeg_len: usize`** — length from SOI through the first **FF D9** (EOI), same semantics as `embedded_jpeg_byte_len_from_offset` today.

**Cache hit**

- Look up **`model`**.
- Compute a **small read window** around the known SOI (padding before SOI for container context):
  - `window_start = soi_offset.saturating_sub(4096)`
  - `read_len = min(file_len - window_start, (soi_offset - window_start) + jpeg_len + 8192)`
- Read **only** that span from the file into memory (no 32 MiB prefix map for this attempt).
- Decode using the **same** TurboJPEG / **`JPEG_TRY_LENS`** policy as today, via an internal **`&[u8]`**-based path that **does not** change the **`JPEG_TRY_LENS`** table or its probe loop behavior.
- **Success:** return the same result shape as the legacy path.
- **Failure** (decode error, bad window, offset drift): **remove** the cache entry for that model and fall through to the **full** legacy path.

**Cache miss**

- Run the **existing** pipeline unchanged: mmap, `mmap_prefix_len(..., RAW_EMBED_SCAN_BYTES)`, `best_embedded_jpeg_offset`, `decode_embedded_jpeg_at_offset`.

**Populate cache (after legacy success)**

- Only when Phase 1 produced a **`model`** **and** `embedded_jpeg_byte_len_from_offset` returns **`Some(jpeg_len)`** after the winning offset is known: **`insert(model, SoiCacheEntry { soi_offset, jpeg_len })`**.
- If **`jpeg_len`** cannot be determined, **do not** insert (cannot satisfy tight read sizing on hits).

## Cache rules

| Topic | Decision |
|--------|-----------|
| Storage | In-memory only: **`DashMap`**, lazily initialized with **`std::sync::OnceLock`** |
| Lifetime | **Per process session** — not persisted; warms on first file per camera body per folder session |
| Key | Exact EXIF **Model** string |
| Value | **`soi_offset`** + **`jpeg_len`** (option **A** — enables **`(jpeg_size + 8192)`**-style bounded reads with correct geometry) |
| Concurrency | **`DashMap`** is sufficient for parallel thumbnail workers; **no** extra **`Mutex`** around the map |

## Fallback contract

The cache is **transparent**:

- Any failure in Phase 1, cache miss, invalid entry, or failed fast-path decode → **legacy full-prefix scan** runs **unchanged**.
- **Correctness** is identical to pre-cache behavior; performance is the optimization.

## Internal refactor (allowed)

- Factor shared logic so **`decode_embedded_jpeg_at_offset`** and the fast path both call a **`&[u8]`**-based helper, **without** modifying **`JPEG_TRY_LENS`** contents or the structure of its probe loops.

## Dependencies (`src-tauri/Cargo.toml`)

- **`dashmap = "6"`** — add.
- **`kamadak-exif = "0.5"`** — add (not present as of this spec).

## Logging (temporary)

- **`eprintln!`** (or equivalent) for verification:
  - **`[soi_cache] hit model=X offset=Y`** (and optionally **`jpeg_len=Z`**).
  - **`[soi_cache] miss model=X`** when the model was extracted but no cache entry exists.
- Remove or gate after validation if desired.

## What not to change

- Do **not** change **`JPEG_TRY_LENS`** probe loops (values or control flow inside those loops).
- Do **not** change the disk cache **hit** path (**`dest.is_file()`** fast return).
- Do **not** change **`ratings.rs`**, **`thumbnail_cache_index.rs`**, or **`lib.rs`**.
- Do **not** change the **frontend**.

## Testing

### Correctness

- Preserve existing **`thumbnail.rs`** tests (fake CR2 ordering, largest embed wins, decompress bounds, etc.).
- Add tests that exercise **model extraction** and **cache warm + hit** using synthetic blobs with a valid **Model** tag in the first 64 KB and known embedded JPEG layout where feasible.

### Performance — read-bytes regression guard

To lock in the **I/O reduction** guarantee (not just “decode still works”), add a **test-only** surface that counts **bytes read from the file** on the RAW embedded path (or the specific code path used for prefix vs window reads):

- After **cache warm** (first decode for a given model completes via the legacy path and inserts the entry), the **second** decode for a **different file** of the **same model** must use the fast path and record **`read_len < RAW_EMBED_SCAN_BYTES`** (32 MiB).
- **Assert** that inequality in a dedicated test so a future refactor cannot regress to “still correct but full 32 MiB read every time.”
- The counter must be **`#[cfg(test)]`** (or test-only atomic) so production builds pay **no** overhead in release unless explicitly desired.

## Success criteria

- On known bodies with stable layout, **second and later** files show **sub-32 MiB** read totals for the embedded-JPEG discovery path **and** pass the performance assertion test.
- Behavior matches legacy output when the cache is cold, invalidated, or skipped.
- No changes outside **`thumbnail.rs`** + **`Cargo.toml`** beyond the listed dependency lines.

## References

- Implementation target: `src-tauri/src/thumbnail.rs` (`RAW_EMBED_SCAN_BYTES`, `best_embedded_jpeg_offset`, `decode_embedded_jpeg_at_offset`, `try_embedded_jpeg_best*`).
- Related: [2026-03-21-thumbnail-pipeline-design.md](./2026-03-21-thumbnail-pipeline-design.md).

**Status:** Approved for implementation planning (2026-03-22).
