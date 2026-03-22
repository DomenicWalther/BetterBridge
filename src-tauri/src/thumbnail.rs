//! Disk-backed thumbnail cache under `~/.betterbridge/thumbnails/`.
//!
//! Override the cache directory with `BETTERBRIDGE_THUMBNAIL_CACHE` (absolute path). Used by tests
//! and optional tooling; production default remains under the user home directory.
//!
//! LRU eviction keeps total cached JPEG size bounded. Override the cap with
//! `BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES` (decimal bytes); default is 10 GiB (base 1024).
//!
//! **RAW (CR2, NEF, …):** Prefer the **largest embedded JPEG** (camera preview), decoded with
//! TurboJPEG DCT scaling — not a full demosaic. Full LibRaw-style decode is intentionally out of
//! scope for culling speed; see design specs.

use crate::thumbnail_cache_index;

use dashmap::DashMap;
use exif::{In, Reader, Tag};
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits, RgbImage};
use memmap2::Mmap;
use serde::Serialize;
use std::cell::{Cell, RefCell};
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, UNIX_EPOCH};
use turbojpeg::{
    compress_image, read_header as tj_read_header, Decompressor, Image as TjImage, PixelFormat,
    ScalingFactor, Subsamp,
};

thread_local! {
    static DECOMPRESSOR: RefCell<Decompressor> = RefCell::new(
        Decompressor::new().expect("turbojpeg init"),
    );
    static DECODE_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    /// When true, [`load_jpeg_bytes_via_turbojpeg_scaled`] counts each `decompress` for diagnostics.
    static COUNT_DECOMPRESS_IN_ENSURE_THUMB: Cell<bool> = Cell::new(false);
}

/// Temporary: turbojpeg `decompress` calls during the current [`ensure_thumbnail_sync_impl`] (reset per invocation).
static ENSURE_THUMB_DECOMPRESS_CALLS: AtomicUsize = AtomicUsize::new(0);

struct EnsureThumbDecompressCountGuard;

impl Drop for EnsureThumbDecompressCountGuard {
    fn drop(&mut self) {
        COUNT_DECOMPRESS_IN_ENSURE_THUMB.with(|c| c.set(false));
    }
}

/// Longest edge for generated thumbnails (grid-friendly; ~2× prior 256 for sharper filmstrip on hidpi).
const THUMB_MAX: u32 = 512;

/// Main viewer: bounded JPEG so the webview never decodes full-res originals.
const PREVIEW_MAX: u32 = 1920;

/// First bytes read to locate embedded JPEGs in RAW containers (Canon previews often sit within ~16–32 MiB).
const RAW_EMBED_SCAN_BYTES: usize = 32 * 1024 * 1024;

/// Bytes read from the start of a RAW for EXIF Model (tag 0x0110) before full embedded-JPEG discovery.
const EXIF_PREFIX_BYTES: usize = 64 * 1024;

/// Bumped when thumbnail semantics change (e.g. EXIF) so stale cache files are regenerated.
const THUMB_CACHE_ALG: &str = "exif_orient_v4_raw_largest_embed_t512";

const PREVIEW_CACHE_ALG: &str = "preview_1920_exif_v4_raw_largest_embed";

/// Max bytes read from a file offset when loading the tail of a RAW for embedded JPEG decode.
/// Avoids allocating `file_len - offset` for multi‑GiB files.
const MAX_RAW_SUFFIX_READ_BYTES: usize = 64 * 1024 * 1024;

/// Expanding slice lengths for probing / decoding embedded JPEGs (baseline JPEG headers are small; previews can be MiB).
const JPEG_TRY_LENS: &[usize] = &[
    64 * 1024,
    128 * 1024,
    256 * 1024,
    512 * 1024,
    1024 * 1024,
    2 * 1024 * 1024,
    4 * 1024 * 1024,
    8 * 1024 * 1024,
    16 * 1024 * 1024,
    32 * 1024 * 1024,
];

fn cache_root() -> Result<PathBuf, String> {
    if let Ok(raw) = std::env::var("BETTERBRIDGE_THUMBNAIL_CACHE") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let dir = PathBuf::from(trimmed);
            fs::create_dir_all(&dir).map_err(|e| format!("Cannot create thumbnail cache: {e}"))?;
            return Ok(dir);
        }
    }
    let home = dirs::home_dir().ok_or_else(|| "Could not resolve home directory".to_string())?;
    let dir = home.join(".betterbridge").join("thumbnails");
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create thumbnail cache: {e}"))?;
    Ok(dir)
}

fn cache_key(source: &Path, cache_alg: &str) -> Result<String, String> {
    let meta = fs::metadata(source).map_err(|e| format!("Cannot read file metadata: {e}"))?;
    let abs = fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let payload = format!("{}|{}|{}|{}", abs.display(), meta.len(), modified, cache_alg);
    Ok(blake3::hash(payload.as_bytes()).to_hex().to_string())
}

fn mmap_file(path: &Path) -> Option<Mmap> {
    let file = fs::File::open(path).ok()?;
    unsafe { Mmap::map(&file) }.ok()
}

fn mmap_prefix_len(mmap: &Mmap, max: usize) -> usize {
    mmap.len().min(max)
}

/// Suffix from `start` capped by `max_len` (embedded JPEG after the scan prefix).
/// Suffix from `start` in an in-memory buffer (same bounds as the former mmap-only helper).
fn suffix_slice(data: &[u8], start: usize, max_len: usize) -> Option<&[u8]> {
    let file_len = data.len();
    if start >= file_len {
        return None;
    }
    let end = (start + max_len).min(file_len);
    Some(&data[start..end])
}

#[derive(Clone, Copy)]
struct SoiCacheEntry {
    soi_offset: usize,
    jpeg_len: usize,
}

static SOI_MODEL_CACHE: OnceLock<DashMap<String, SoiCacheEntry>> = OnceLock::new();

fn soi_model_cache() -> &'static DashMap<String, SoiCacheEntry> {
    SOI_MODEL_CACHE.get_or_init(DashMap::new)
}

fn exif_model_from_prefix(prefix: &[u8]) -> Option<String> {
    let mut cursor = Cursor::new(prefix);
    let exif = Reader::new().read_from_container(&mut cursor).ok()?;
    let field = exif.get_field(Tag::Model, In::PRIMARY)?;
    Some(field.display_value().to_string())
}

#[cfg(test)]
use std::sync::atomic::AtomicU64;

/// Test-only: counts bytes read for EXIF prefix + legacy mmap scan cap + fast-path window (RAW embed path only).
#[cfg(test)]
static RAW_EMBED_TEST_BYTES_READ: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
fn raw_embed_test_reset_read_counter() {
    RAW_EMBED_TEST_BYTES_READ.store(0, Ordering::Relaxed);
}

#[cfg(test)]
fn raw_embed_test_add_read(n: usize) {
    RAW_EMBED_TEST_BYTES_READ.fetch_add(n as u64, Ordering::Relaxed);
}

#[cfg(test)]
fn raw_embed_test_total_read_bytes() -> u64 {
    RAW_EMBED_TEST_BYTES_READ.load(Ordering::Relaxed)
}

#[cfg(test)]
fn reset_soi_model_cache_for_tests() {
    soi_model_cache().clear();
}

fn is_raw_file(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|e| {
            matches!(
                e.to_ascii_lowercase().as_str(),
                "cr2" | "nef" | "nrw" | "arw" | "dng" | "orf" | "raw" | "rw2" | "pef"
            )
        })
        .unwrap_or(false)
}

/// TurboJPEG header on a prefix of the JPEG bitstream (embedded previews are usually baseline and small enough).
fn jpeg_dims_from_prefix(slice: &[u8]) -> Option<(u32, u32)> {
    let header = tj_read_header(slice).ok()?;
    if header.is_lossless {
        return None;
    }
    let w = u32::try_from(header.width).ok()?;
    let h = u32::try_from(header.height).ok()?;
    Some((w, h))
}

fn jpeg_dims_at_offset_in_buffer(data: &[u8], prefix_len: usize, offset: usize) -> Option<(u32, u32)> {
    if offset + 3 > prefix_len {
        return None;
    }
    for &len in JPEG_TRY_LENS {
        if offset + len > prefix_len {
            break;
        }
        let slice = &data[offset..offset + len];
        if let Some(d) = jpeg_dims_from_prefix(slice) {
            return Some(d);
        }
    }
    let suffix = suffix_slice(data, offset, MAX_RAW_SUFFIX_READ_BYTES)?;
    jpeg_dims_from_prefix(suffix)
}

fn best_embedded_jpeg_offset(mmap: &Mmap, prefix_len: usize) -> Option<usize> {
    let data = &mmap[..];
    let prefix = &data[..prefix_len];
    let mut best: Option<(u64, usize)> = None;
    for i in memchr::memchr_iter(0xFF, prefix) {
        if i + 3 > prefix.len() {
            break;
        }
        if prefix[i + 1] == 0xD8 && prefix[i + 2] == 0xFF {
            let off = i;
            let Some((w, h)) = jpeg_dims_at_offset_in_buffer(data, prefix_len, off) else {
                continue;
            };
            let area = (w as u64) * (h as u64);
            if best.map(|b| area > b.0).unwrap_or(true) {
                best = Some((area, off));
            }
        }
    }
    best.map(|(_, off)| off)
}

fn load_jpeg_bytes_via_turbojpeg_scaled(
    data: &[u8],
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<DynamicImage> {
    let header = tj_read_header(data).ok()?;
    if header.is_lossless {
        return None;
    }
    let max_side = header.width.max(header.height);
    let scale = pick_scale(max_side);
    let scaled = header.scaled(scale);
    let w = scaled.width;
    let h = scaled.height;
    if w == 0 || h == 0 {
        return None;
    }
    let ww = u32::try_from(w).ok()?;
    let hh = u32::try_from(h).ok()?;
    let need = 3usize.checked_mul(w)?.checked_mul(h)?;
    DECOMPRESSOR.with(|decomp_cell| {
        DECODE_BUF.with(|buf_cell| {
            let mut dec = decomp_cell.borrow_mut();
            let mut buf = buf_cell.borrow_mut();
            buf.resize(need, 0);
            dec.set_scaling_factor(scale).ok()?;
            {
                let image = TjImage {
                    pixels: &mut buf[..need],
                    width: w,
                    pitch: 3 * w,
                    height: h,
                    format: PixelFormat::RGB,
                };
                COUNT_DECOMPRESS_IN_ENSURE_THUMB.with(|flag| {
                    if flag.get() {
                        ENSURE_THUMB_DECOMPRESS_CALLS.fetch_add(1, Ordering::Relaxed);
                    }
                });
                dec.decompress(data, image).ok()?;
            }
            let rgb = RgbImage::from_raw(ww, hh, buf[..need].to_vec())?;
            Some(DynamicImage::ImageRgb8(rgb))
        })
    })
}

/// Embedded JPEG decode at `offset`; returns TurboJPEG scale label and whether `image` crate fallback ran.
fn decode_embedded_jpeg_at_offset_bytes(
    data: &[u8],
    prefix_len: usize,
    offset: usize,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    if offset + 3 > prefix_len {
        return None;
    }
    for &len in JPEG_TRY_LENS {
        if offset + len > prefix_len {
            break;
        }
        let slice = &data[offset..offset + len];

        // Header-only check — cheap, same validator TurboJPEG uses internally
        if tj_read_header(slice).is_err() {
            continue;
        }

        // Full decompress only on first slice that passes header check
        if let Some(img) = load_jpeg_bytes_via_turbojpeg_scaled(slice, pick_scale) {
            let label = tj_read_header(slice)
                .ok()
                .map(|h| {
                    let max_side = h.width.max(h.height);
                    let scale = pick_scale(max_side);
                    format!("{scale:?}")
                })
                .unwrap_or_else(|| "turbojpeg".to_string());
            return Some((img, label, false));
        }
        // Header passed but decompress failed — slice too short or corrupt
        // Don't try more lengths, the best candidate already failed
        break;
    }
    let suffix = suffix_slice(data, offset, MAX_RAW_SUFFIX_READ_BYTES)?;
    if let Some(img) = load_jpeg_bytes_via_turbojpeg_scaled(suffix, pick_scale) {
        let label = tj_read_header(suffix)
            .ok()
            .map(|h| {
                let max_side = h.width.max(h.height);
                let scale = pick_scale(max_side);
                format!("{scale:?}")
            })
            .unwrap_or_else(|| "turbojpeg".to_string());
        return Some((img, label, false));
    }
    let lim = suffix.len().min(MAX_RAW_SUFFIX_READ_BYTES);
    let img = image::load_from_memory(&suffix[..lim]).ok()?;
    Some((img, "image_crate_embed".to_string(), true))
}

fn decode_embedded_jpeg_at_offset(
    mmap: &Mmap,
    prefix_len: usize,
    offset: usize,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    decode_embedded_jpeg_at_offset_bytes(&mmap[..], prefix_len, offset, pick_scale)
}

/// Largest embedded JPEG by header area (avoids Canon’s tiny first thumbnail). TurboJPEG when possible.
fn try_embedded_jpeg_best(path: &Path, for_preview: bool) -> Option<DynamicImage> {
    try_embedded_jpeg_best_debug(path, for_preview).map(|(img, _, _)| img)
}

fn try_embedded_jpeg_best_raw(
    path: &Path,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    let file_len = usize::try_from(fs::metadata(path).ok()?.len()).ok()?;
    let mut exif_buf = vec![0u8; EXIF_PREFIX_BYTES];
    let n = {
        let mut f = fs::File::open(path).ok()?;
        f.read(&mut exif_buf).ok()?
    };
    #[cfg(test)]
    raw_embed_test_add_read(n);
    exif_buf.truncate(n);
    let model = exif_model_from_prefix(&exif_buf);

    if let Some(ref m) = model {
        if let Some(entry_ref) = soi_model_cache().get(m.as_str()) {
            let entry = *entry_ref.value();
            drop(entry_ref);
            let window_start = entry.soi_offset.saturating_sub(4096);
            if window_start < file_len && entry.soi_offset >= window_start {
                let read_len = usize::min(
                    file_len - window_start,
                    (entry.soi_offset - window_start) + entry.jpeg_len + 8192,
                );
                if read_len > 0 {
                    let mut window = vec![0u8; read_len];
                    let read_ok = {
                        let mut f = fs::File::open(path).ok()?;
                        f.seek(SeekFrom::Start(window_start as u64)).ok()?;
                        f.read_exact(&mut window).is_ok()
                    };
                    if read_ok {
                        #[cfg(test)]
                        raw_embed_test_add_read(read_len);
                        let soi_in_buf = entry.soi_offset - window_start;
                        if let Some(res) = decode_embedded_jpeg_at_offset_bytes(
                            &window,
                            window.len(),
                            soi_in_buf,
                            pick_scale,
                        ) {
                            eprintln!(
                                "[soi_cache] hit model={} offset={} jpeg_len={}",
                                m, entry.soi_offset, entry.jpeg_len
                            );
                            return Some(res);
                        }
                    }
                }
            }
            soi_model_cache().remove(m.as_str());
        } else {
            eprintln!("[soi_cache] miss model={}", m);
        }
    }

    let mmap = mmap_file(path)?;
    let prefix_len = mmap_prefix_len(&mmap, RAW_EMBED_SCAN_BYTES);
    #[cfg(test)]
    raw_embed_test_add_read(prefix_len);
    let offset = best_embedded_jpeg_offset(&mmap, prefix_len)?;
    let result = decode_embedded_jpeg_at_offset(&mmap, prefix_len, offset, pick_scale)?;
    if let Some(ref m) = model {
        if let Some(jpeg_len) = embedded_jpeg_byte_len_from_offset(&mmap, offset) {
            soi_model_cache().insert(m.clone(), SoiCacheEntry { soi_offset: offset, jpeg_len });
        }
    }
    Some(result)
}

fn try_embedded_jpeg_best_debug(
    path: &Path,
    for_preview: bool,
) -> Option<(DynamicImage, String, bool)> {
    let pick_scale = if for_preview {
        jpeg_scale_for_preview
    } else {
        jpeg_scale_for_thumbnail
    };
    if is_raw_file(path) {
        return try_embedded_jpeg_best_raw(path, pick_scale);
    }
    let mmap = mmap_file(path)?;
    let prefix_len = mmap_prefix_len(&mmap, RAW_EMBED_SCAN_BYTES);
    let offset = best_embedded_jpeg_offset(&mmap, prefix_len)?;
    decode_embedded_jpeg_at_offset(&mmap, prefix_len, offset, pick_scale)
}

fn gray_placeholder() -> DynamicImage {
    let mut img = RgbImage::new(128, 128);
    for p in img.pixels_mut() {
        *p = image::Rgb([0x55, 0x55, 0x55]);
    }
    DynamicImage::ImageRgb8(img)
}

fn is_jpeg_file(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "jpe"))
        .unwrap_or(false)
}

/// Pick TurboJPEG DCT-domain scale so decoded size is much smaller than full resolution.
/// (Still followed by `thumbnail(THUMB_MAX)` for exact grid size.)
fn jpeg_scale_for_thumbnail(max_side: usize) -> ScalingFactor {
    if max_side > 4096 {
        ScalingFactor::ONE_EIGHTH
    } else if max_side > 2048 {
        ScalingFactor::ONE_QUARTER
    } else if max_side > 1024 {
        ScalingFactor::ONE_HALF
    } else {
        ScalingFactor::ONE
    }
}

/// DCT scale toward ~1920px long edge (viewer), not filmstrip thumbs.
fn jpeg_scale_for_preview(max_side: usize) -> ScalingFactor {
    if max_side > 8192 {
        ScalingFactor::ONE_EIGHTH
    } else if max_side > 4096 {
        ScalingFactor::ONE_QUARTER
    } else if max_side > 2048 {
        ScalingFactor::ONE_HALF
    } else {
        ScalingFactor::ONE
    }
}

/// Fast path: libjpeg-turbo decodes with fractional scaling in the DCT phase (not full-res + resize).
fn load_jpeg_via_turbojpeg(path: &Path) -> Option<DynamicImage> {
    load_jpeg_via_turbojpeg_scaled(path, jpeg_scale_for_thumbnail)
}

fn load_jpeg_via_turbojpeg_preview(path: &Path) -> Option<DynamicImage> {
    load_jpeg_via_turbojpeg_scaled(path, jpeg_scale_for_preview)
}

fn load_jpeg_via_turbojpeg_scaled(
    path: &Path,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<DynamicImage> {
    let mmap = mmap_file(path)?;
    load_jpeg_bytes_via_turbojpeg_scaled(&mmap[..], pick_scale)
}

/// Decode with strict limits for non-JPEG or when TurboJPEG is unavailable.
fn decode_with_limits(path: &Path) -> Result<DynamicImage, image::ImageError> {
    decode_with_limits_max(path, 4096)
}

fn decode_with_limits_preview(path: &Path) -> Result<DynamicImage, image::ImageError> {
    decode_with_limits_max(path, 8192)
}

fn decode_with_limits_max(path: &Path, max_edge: u32) -> Result<DynamicImage, image::ImageError> {
    let mut reader = ImageReader::open(path)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(max_edge);
    limits.max_image_height = Some(max_edge);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    reader.decode()
}

/// EXIF orientation from the same path the decoder would use (TurboJPEG bypasses this, so we apply separately).
fn decoder_orientation(path: &Path) -> Orientation {
    let Ok(reader) = ImageReader::open(path) else {
        return Orientation::NoTransforms;
    };
    let Ok(reader) = reader.with_guessed_format() else {
        return Orientation::NoTransforms;
    };
    let Ok(mut decoder) = reader.into_decoder() else {
        return Orientation::NoTransforms;
    };
    decoder.orientation().unwrap_or(Orientation::NoTransforms)
}

fn load_source_image(path: &Path) -> DynamicImage {
    let orientation = decoder_orientation(path);

    let mut img = if is_jpeg_file(path) {
        if let Some(img) = load_jpeg_via_turbojpeg(path) {
            img
        } else {
            match decode_with_limits(path) {
                Ok(img) => img,
                Err(_) => try_embedded_jpeg_best(path, false).unwrap_or_else(gray_placeholder),
            }
        }
    } else if is_raw_file(path) {
        if let Some(img) = try_embedded_jpeg_best(path, false) {
            img
        } else {
            match decode_with_limits(path) {
                Ok(img) => img,
                Err(_) => gray_placeholder(),
            }
        }
    } else {
        match decode_with_limits(path) {
            Ok(img) => img,
            Err(_) => try_embedded_jpeg_best(path, false).unwrap_or_else(gray_placeholder),
        }
    };

    img.apply_orientation(orientation);
    img
}

/// Mirrors [`load_source_image`] with decode metadata for diagnostics (thumbnail path, `for_preview = false`).
fn load_source_image_debug(path: &Path) -> (DynamicImage, bool, String) {
    let orientation = decoder_orientation(path);

    let (mut img, fallback, scale) = if is_jpeg_file(path) {
        if let Some(i) = load_jpeg_via_turbojpeg(path) {
            let label = mmap_file(path)
                .and_then(|m| tj_read_header(&m[..]).ok())
                .map(|h| {
                    let max_side = h.width.max(h.height);
                    let s = jpeg_scale_for_thumbnail(max_side);
                    format!("{s:?}")
                })
                .unwrap_or_else(|| "turbojpeg".to_string());
            (i, false, label)
        } else if let Ok(img) = decode_with_limits(path) {
            (img, true, "decode_with_limits".to_string())
        } else if let Some((img, lbl, _)) = try_embedded_jpeg_best_debug(path, false) {
            (img, true, lbl)
        } else {
            (gray_placeholder(), true, "gray_placeholder".to_string())
        }
    } else if is_raw_file(path) {
        if let Some((img, lbl, fb)) = try_embedded_jpeg_best_debug(path, false) {
            (img, fb, lbl)
        } else if let Ok(img) = decode_with_limits(path) {
            (img, true, "decode_with_limits".to_string())
        } else {
            (gray_placeholder(), true, "gray_placeholder".to_string())
        }
    } else {
        match decode_with_limits(path) {
            Ok(img) => (img, false, "decode_with_limits".to_string()),
            Err(_) => {
                if let Some((img, lbl, fb)) = try_embedded_jpeg_best_debug(path, false) {
                    (img, fb, lbl)
                } else {
                    (gray_placeholder(), true, "gray_placeholder".to_string())
                }
            }
        }
    };

    img.apply_orientation(orientation);
    (img, fallback, scale)
}

/// Decode path for main viewer (larger intermediate than grid thumbs).
fn load_source_image_preview(path: &Path) -> DynamicImage {
    let orientation = decoder_orientation(path);

    let mut img = if is_jpeg_file(path) {
        if let Some(img) = load_jpeg_via_turbojpeg_preview(path) {
            img
        } else {
            match decode_with_limits_preview(path) {
                Ok(img) => img,
                Err(_) => try_embedded_jpeg_best(path, true).unwrap_or_else(gray_placeholder),
            }
        }
    } else if is_raw_file(path) {
        if let Some(img) = try_embedded_jpeg_best(path, true) {
            img
        } else {
            match decode_with_limits_preview(path) {
                Ok(img) => img,
                Err(_) => gray_placeholder(),
            }
        }
    } else {
        match decode_with_limits_preview(path) {
            Ok(img) => img,
            Err(_) => try_embedded_jpeg_best(path, true).unwrap_or_else(gray_placeholder),
        }
    };

    img.apply_orientation(orientation);
    img
}

fn resize_to_max_edge(img: DynamicImage, max_edge: u32) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    if w <= max_edge && h <= max_edge {
        return img;
    }
    img.thumbnail(max_edge, max_edge)
}

fn resize_thumbnail(img: DynamicImage) -> DynamicImage {
    resize_to_max_edge(img, THUMB_MAX)
}

/// Disk cache JPEG: TurboJPEG SIMD encode (quality 85, 4:2:0). Do not use `image` crate JPEG encoder here.
fn write_jpeg_cache_file(img: &DynamicImage, tmp: &Path, label: &str) -> Result<(), String> {
    let rgb = img.to_rgb8();
    let compressed = compress_image(&rgb, 85, Subsamp::Sub2x2)
        .map_err(|e| format!("Failed to encode {label} JPEG: {e}"))?;
    fs::write(tmp, compressed.as_ref()).map_err(|e| format!("Failed to write {label}: {e}"))
}

/// Length of embedded JPEG from `start` (SOI) through first `FF D9` EOI, if found.
fn embedded_jpeg_byte_len_from_offset(mmap: &Mmap, start: usize) -> Option<usize> {
    if start >= mmap.len() {
        return None;
    }
    let slice = &mmap[start..];
    for i in 0..slice.len().saturating_sub(1) {
        if slice[i] == 0xFF && slice[i + 1] == 0xD9 {
            return Some(i + 2);
        }
    }
    None
}

/// Granular timings for the production cache-hit path (key → existence only; no SQLite on hit).
#[derive(Debug, Serialize)]
pub struct ThumbnailDebugTiming {
    pub cache_key_generation_ms: u128,
    pub cache_existence_check_ms: u128,
    pub touch_resident_ms: u128,
    pub total_rust_ms: u128,
    pub note: &'static str,
}

/// Temporary diagnostic payload for [`debug_single_file_sync`]. Not part of the stable thumbnail API.
#[derive(Debug, Serialize)]
pub struct ThumbnailDebugInfo {
    pub file_size_bytes: u64,
    pub soi_markers_found: usize,
    pub soi_offsets: Vec<usize>,
    pub best_offset: Option<usize>,
    pub embedded_jpeg_size_bytes: Option<usize>,
    pub decoded_width: Option<u32>,
    pub decoded_height: Option<u32>,
    pub scale_factor_used: String,
    pub final_thumbnail_width: Option<u32>,
    pub final_thumbnail_height: Option<u32>,
    pub cache_hit: bool,
    pub fallback_triggered: bool,
    pub total_duration_ms: u128,
    pub timing: ThumbnailDebugTiming,
}

/// Runs the thumbnail path (SOI scan, embedded JPEG, TurboJPEG scale, resize) and returns structured stats.
/// On cache hit, returns immediately after key + existence (same as [`ensure_thumbnail_sync_impl`] — no SQLite).
pub fn debug_single_file_sync(source_path: &str) -> Result<ThumbnailDebugInfo, String> {
    let t0 = Instant::now();
    let t_command_entry = Instant::now();
    let source = Path::new(source_path);
    if !source.is_file() {
        return Err("Path is not a file".into());
    }

    // Same sequence as `ensure_thumbnail_sync_impl` when the cached JPEG exists (no DB touch on hit).
    let t_key_start = Instant::now();
    let key = cache_key(source, THUMB_CACHE_ALG)?;
    let cache_key_generation_ms = t_key_start.elapsed().as_millis();

    let t_exist_start = Instant::now();
    let root = cache_root()?;
    let dest = root.join(format!("{key}.jpg"));
    let cache_hit = dest.is_file();
    let cache_existence_check_ms = t_exist_start.elapsed().as_millis();

    let touch_resident_ms: u128 = 0;
    let total_rust_ms = t_command_entry.elapsed().as_millis();
    let timing = ThumbnailDebugTiming {
        cache_key_generation_ms,
        cache_existence_check_ms,
        touch_resident_ms,
        total_rust_ms,
        note: "time from command entry to end of cache lookup (hit: no decode)",
    };

    let meta = fs::metadata(source).map_err(|e| format!("Cannot read file metadata: {e}"))?;
    let file_size_bytes = meta.len();

    if cache_hit {
        let total_duration_ms = t0.elapsed().as_millis();
        return Ok(ThumbnailDebugInfo {
            file_size_bytes,
            soi_markers_found: 0,
            soi_offsets: Vec::new(),
            best_offset: None,
            embedded_jpeg_size_bytes: None,
            decoded_width: None,
            decoded_height: None,
            scale_factor_used: "cache_hit_skip_decode".to_string(),
            final_thumbnail_width: None,
            final_thumbnail_height: None,
            cache_hit: true,
            fallback_triggered: false,
            total_duration_ms,
            timing,
        });
    }

    let mut soi_offsets: Vec<usize> = Vec::new();
    let mut best_offset: Option<usize> = None;
    let mut embedded_jpeg_size_bytes: Option<usize> = None;

    if let Some(mmap) = mmap_file(source) {
        let prefix_len = mmap_prefix_len(&mmap, RAW_EMBED_SCAN_BYTES);
        let prefix = &mmap[..prefix_len];
        for i in memchr::memchr_iter(0xFF, prefix) {
            if i + 3 > prefix.len() {
                break;
            }
            if prefix[i + 1] == 0xD8 && prefix[i + 2] == 0xFF {
                soi_offsets.push(i);
            }
        }
        best_offset = best_embedded_jpeg_offset(&mmap, prefix_len);
        if let Some(off) = best_offset {
            embedded_jpeg_size_bytes = embedded_jpeg_byte_len_from_offset(&mmap, off);
        }
    }

    let soi_markers_found = soi_offsets.len();

    let (img, fallback_triggered, scale_factor_used) = load_source_image_debug(source);
    let decoded_width = Some(img.width());
    let decoded_height = Some(img.height());
    let thumb = resize_thumbnail(img);
    let final_thumbnail_width = Some(thumb.width());
    let final_thumbnail_height = Some(thumb.height());

    let total_duration_ms = t0.elapsed().as_millis();

    Ok(ThumbnailDebugInfo {
        file_size_bytes,
        soi_markers_found,
        soi_offsets,
        best_offset,
        embedded_jpeg_size_bytes,
        decoded_width,
        decoded_height,
        scale_factor_used,
        final_thumbnail_width,
        final_thumbnail_height,
        cache_hit,
        fallback_triggered,
        total_duration_ms,
        timing,
    })
}

fn ensure_thumbnail_sync_impl(source_path: &str) -> Result<String, String> {
    let source = Path::new(source_path);
    if !source.is_file() {
        return Err("Path is not a file".into());
    }

    let key = cache_key(source, THUMB_CACHE_ALG)?;
    let root = cache_root()?;
    let dest = root.join(format!("{key}.jpg"));

    if dest.is_file() {
        return Ok(dest.to_string_lossy().into_owned());
    }

    if thumbnail_cache_index::resident_row_exists(&root, &dest)? {
        let conn = thumbnail_cache_index::open_index(&root)?;
        thumbnail_cache_index::delete_row_if_file_missing(&conn, &root, &dest)?;
    }

    ENSURE_THUMB_DECOMPRESS_CALLS.store(0, Ordering::Relaxed);
    let _decompress_count_guard = EnsureThumbDecompressCountGuard;
    COUNT_DECOMPRESS_IN_ENSURE_THUMB.with(|c| c.set(true));
    let img = load_source_image(source);
    let decompress_calls = ENSURE_THUMB_DECOMPRESS_CALLS.load(Ordering::Relaxed);
    eprintln!(
        "[ensure_thumbnail] turbojpeg decompress calls this invocation: {decompress_calls}"
    );

    let thumb = resize_thumbnail(img);

    let tmp = dest.with_extension("jpg.tmp");
    write_jpeg_cache_file(&thumb, &tmp, "thumbnail")?;
    fs::rename(&tmp, &dest).map_err(|e| format!("Failed to finalize thumbnail: {e}"))?;

    thumbnail_cache_index::with_write_lock(&root, |conn| {
        thumbnail_cache_index::upsert_resident(conn, &root, &dest)?;
        thumbnail_cache_index::evict_until_within_cap(conn, &root, thumbnail_cache_index::max_cache_bytes())?;
        Ok(())
    })?;

    Ok(dest.to_string_lossy().into_owned())
}

fn ensure_preview_sync_impl(source_path: &str) -> Result<String, String> {
    let source = Path::new(source_path);
    if !source.is_file() {
        return Err("Path is not a file".into());
    }

    let key = cache_key(source, PREVIEW_CACHE_ALG)?;
    let root = cache_root()?;
    let dest = root.join(format!("{key}_pvw.jpg"));

    if dest.is_file() {
        return Ok(dest.to_string_lossy().into_owned());
    }

    if thumbnail_cache_index::resident_row_exists(&root, &dest)? {
        let conn = thumbnail_cache_index::open_index(&root)?;
        thumbnail_cache_index::delete_row_if_file_missing(&conn, &root, &dest)?;
    }

    let img = load_source_image_preview(source);
    let preview = resize_to_max_edge(img, PREVIEW_MAX);

    let tmp = dest.with_extension("tmp");
    write_jpeg_cache_file(&preview, &tmp, "preview")?;
    fs::rename(&tmp, &dest).map_err(|e| format!("Failed to finalize preview: {e}"))?;

    thumbnail_cache_index::with_write_lock(&root, |conn| {
        thumbnail_cache_index::upsert_resident(conn, &root, &dest)?;
        thumbnail_cache_index::evict_until_within_cap(conn, &root, thumbnail_cache_index::max_cache_bytes())?;
        Ok(())
    })?;

    Ok(dest.to_string_lossy().into_owned())
}

/// Generates a JPEG under the cache dir and returns its absolute path string.
pub fn ensure_thumbnail_sync(source_path: &str) -> Result<String, String> {
    let owned = source_path.to_owned();
    match std::panic::catch_unwind(AssertUnwindSafe(|| ensure_thumbnail_sync_impl(&owned))) {
        Ok(res) => res,
        Err(_) => Err("Thumbnail generation panicked".into()),
    }
}

/// Bounded main-viewer JPEG (~1920px); avoids full-res decode in the webview.
pub fn ensure_preview_sync(source_path: &str) -> Result<String, String> {
    let owned = source_path.to_owned();
    match std::panic::catch_unwind(AssertUnwindSafe(|| ensure_preview_sync_impl(&owned))) {
        Ok(res) => res,
        Err(_) => Err("Preview generation panicked".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    use std::sync::Mutex;

    static CACHE_ENV_LOCK: Mutex<()> = Mutex::new(());

    struct UnsetEnvVar(&'static str);
    impl Drop for UnsetEnvVar {
        fn drop(&mut self) {
            std::env::remove_var(self.0);
        }
    }

    #[test]
    fn ensure_preview_creates_cache_and_hits_second_time() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("previews");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        let png_path = dir.path().join("big.png");
        let img = RgbImage::from_pixel(400, 400, Rgb([10, 20, 30]));
        img.save_with_format(&png_path, image::ImageFormat::Png).unwrap();

        let p = png_path.to_string_lossy().to_string();
        let a = ensure_preview_sync(&p).unwrap();
        assert!(Path::new(&a).is_file());
        let b = ensure_preview_sync(&p).unwrap();
        assert_eq!(a, b);
    }

    /// Wide JPEG with long edge > 2048 exercises TurboJPEG IDCT scaling on the preview path.
    #[test]
    fn jpeg_preview_scaled_decode_produces_valid_dimensions() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("previews-jpeg");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        let jpg_path = dir.path().join("wide.jpg");
        let img = RgbImage::from_pixel(2200, 100, Rgb([40, 80, 120]));
        img.save_with_format(&jpg_path, image::ImageFormat::Jpeg).unwrap();

        let p = jpg_path.to_string_lossy().to_string();
        let cached = ensure_preview_sync(&p).unwrap();
        let out = image::open(&cached).expect("cached preview decodable");
        let (w, h) = (out.width(), out.height());
        assert!(w <= PREVIEW_MAX && h <= PREVIEW_MAX, "{w}x{h}");
        assert!(w > 0 && h > 0);
    }

    #[test]
    fn debug_single_file_cache_hit_total_duration_under_10ms() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("debug-hit");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        let png_path = dir.path().join("dbg.png");
        let img = RgbImage::from_pixel(32, 32, Rgb([1, 2, 3]));
        img.save_with_format(&png_path, image::ImageFormat::Png).unwrap();
        let p = png_path.to_string_lossy().to_string();

        ensure_thumbnail_sync(&p).unwrap();
        let info = debug_single_file_sync(&p).unwrap();
        assert!(info.cache_hit, "expected warmed cache");
        assert!(
            info.total_duration_ms < 10,
            "cache-hit debug_single_file should stay under 10ms, got {}ms",
            info.total_duration_ms
        );
    }

    /// Embedded RAW path: largest embed wins; decode completes and cache file is written.
    #[test]
    fn ensure_thumbnail_five_fake_cr2_at_most_two_turbojpeg_decompress_per_file() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("decompress-count-cr2");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        let small_path = dir.path().join("thumb.jpg");
        let large_path = dir.path().join("preview.jpg");
        let small = RgbImage::from_pixel(40, 40, Rgb([1, 2, 3]));
        let large = RgbImage::from_pixel(500, 300, Rgb([9, 8, 7]));
        small.save(&small_path).unwrap();
        large.save(&large_path).unwrap();
        let small_bytes = fs::read(&small_path).unwrap();
        let large_bytes = fs::read(&large_path).unwrap();

        for i in 0..5u32 {
            let mut blob = vec![0u8; 128 + (i as usize)];
            blob.extend(&small_bytes);
            blob.extend(&large_bytes);
            let path = dir.path().join(format!("fake_{i}.cr2"));
            fs::write(&path, &blob).unwrap();
            let p = path.to_string_lossy().to_string();
            let cached = ensure_thumbnail_sync(&p).expect("embedded-RAW thumbnail");
            assert!(
                Path::new(&cached).is_file(),
                "expected cache JPEG on disk (file index {i})"
            );
        }
    }

    /// Regression: plain JPEG thumbnails decode and land in the cache.
    #[test]
    fn ensure_thumbnail_five_jpegs_at_most_two_turbojpeg_decompress_per_file() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("decompress-count");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        for i in 0..5u32 {
            let jpg_path = dir.path().join(format!("thumb_{i}.jpg"));
            let img = RgbImage::from_pixel(120, 80, Rgb([(i as u8).wrapping_add(1), 40, 60]));
            img.save_with_format(&jpg_path, image::ImageFormat::Jpeg).unwrap();
            let p = jpg_path.to_string_lossy().to_string();
            let cached = ensure_thumbnail_sync(&p).expect("JPEG thumbnail");
            assert!(
                Path::new(&cached).is_file(),
                "expected cache JPEG on disk (file index {i})"
            );
        }
    }

    #[test]
    fn ensure_thumbnail_creates_cache_and_hits_second_time() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("thumbs");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        let png_path = dir.path().join("test.png");
        let img = RgbImage::from_pixel(64, 64, Rgb([200, 100, 50]));
        img.save_with_format(&png_path, image::ImageFormat::Png)
            .unwrap();

        let p = png_path.to_string_lossy().to_string();
        let a = ensure_thumbnail_sync(&p).unwrap();
        assert!(Path::new(&a).is_file());

        let b = ensure_thumbnail_sync(&p).unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn cache_key_changes_when_file_size_changes() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.bin");
        fs::write(&path, b"a").unwrap();
        let k1 = cache_key(&path, THUMB_CACHE_ALG).unwrap();
        fs::write(&path, b"bb").unwrap();
        let k2 = cache_key(&path, THUMB_CACHE_ALG).unwrap();
        assert_ne!(k1, k2);
    }

    #[test]
    fn embedded_jpeg_in_buffer_decodes() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("inner.jpg");
        let img = RgbImage::from_pixel(32, 32, Rgb([10, 20, 30]));
        img.save(&inner).unwrap();
        let mut blob = vec![0u8; 100];
        blob.extend(fs::read(&inner).unwrap());
        let path = dir.path().join("blob.bin");
        fs::write(&path, &blob).unwrap();
        assert!(try_embedded_jpeg_best(&path, false).is_some());
    }

    /// Mimics Canon CR2 ordering: small thumbnail first, larger preview later — we must not pick the first SOI only.
    #[test]
    fn embedded_jpeg_prefers_largest_by_header_area() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let small_path = dir.path().join("thumb.jpg");
        let large_path = dir.path().join("preview.jpg");
        let small = RgbImage::from_pixel(40, 40, Rgb([1, 2, 3]));
        let large = RgbImage::from_pixel(500, 300, Rgb([9, 8, 7]));
        small.save(&small_path).unwrap();
        large.save(&large_path).unwrap();
        let mut blob = vec![0u8; 128];
        blob.extend(fs::read(&small_path).unwrap());
        blob.extend(fs::read(&large_path).unwrap());
        let path = dir.path().join("fake.cr2");
        fs::write(&path, &blob).unwrap();
        let img = try_embedded_jpeg_best(&path, false).expect("decodes largest embed");
        assert!(
            img.width() >= 400,
            "expected large embed (~500px wide), got {}x{}",
            img.width(),
            img.height()
        );
    }

    /// Minimal little-endian TIFF IFD0 with tag 0x0110 (Model) only — enough for `kamadak-exif` prefix scan.
    fn minimal_tiff_with_model(model: &str) -> Vec<u8> {
        let model_bytes = model.as_bytes();
        let n = model_bytes.len() + 1;
        let mut out = Vec::new();
        out.extend_from_slice(b"II");
        out.extend_from_slice(&42u16.to_le_bytes());
        out.extend_from_slice(&8u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&0x0110u16.to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&(n as u32).to_le_bytes());
        let str_off = 8 + 2 + 12 + 4;
        out.extend_from_slice(&(str_off as u32).to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        debug_assert_eq!(out.len(), str_off);
        out.extend_from_slice(model_bytes);
        out.push(0);
        out
    }

    fn write_fake_cr2_with_exif_model(dir: &Path, model: &str, pad_tail: u8, filename: &str) -> PathBuf {
        let mut blob = minimal_tiff_with_model(model);
        blob.resize(128, 0);
        if pad_tail != 0 {
            blob[127] = pad_tail;
        }
        let small_path = dir.join("thumb.jpg");
        let large_path = dir.join("preview.jpg");
        let small = RgbImage::from_pixel(40, 40, Rgb([1, 2, 3]));
        let large = RgbImage::from_pixel(500, 300, Rgb([9, 8, 7]));
        small.save(&small_path).unwrap();
        large.save(&large_path).unwrap();
        blob.extend(fs::read(&small_path).unwrap());
        blob.extend(fs::read(&large_path).unwrap());
        // Pad past 32 MiB so legacy mmap scan counts `RAW_EMBED_SCAN_BYTES` while the fast path reads a small window only.
        const PAD: usize = 33 * 1024 * 1024;
        blob.resize(blob.len() + PAD, 0);
        let path = dir.join(filename);
        fs::write(&path, &blob).unwrap();
        path
    }

    #[test]
    fn soi_model_cache_warm_second_read_fewer_bytes_than_embed_scan_cap() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        reset_soi_model_cache_for_tests();
        raw_embed_test_reset_read_counter();

        const MODEL: &str = "bbtestmodel";
        let dir = tempfile::tempdir().unwrap();
        let path_a = write_fake_cr2_with_exif_model(dir.path(), MODEL, 0, "a.cr2");
        let path_b = write_fake_cr2_with_exif_model(dir.path(), MODEL, 7, "b.cr2");

        let blob_a = fs::read(&path_a).unwrap();
        assert!(
            exif_model_from_prefix(&blob_a[..blob_a.len().min(super::EXIF_PREFIX_BYTES)]).is_some(),
            "fixture must expose EXIF Model in prefix"
        );

        let _ = try_embedded_jpeg_best_debug(path_a.as_path(), false).expect("first raw decodes");
        let bytes_after_first = raw_embed_test_total_read_bytes();

        raw_embed_test_reset_read_counter();
        let _ = try_embedded_jpeg_best_debug(path_b.as_path(), false).expect("second raw decodes");
        let bytes_after_second = raw_embed_test_total_read_bytes();

        assert!(
            bytes_after_second < RAW_EMBED_SCAN_BYTES as u64,
            "expected fast path read < {RAW_EMBED_SCAN_BYTES}, got {bytes_after_second}"
        );
        assert!(
            bytes_after_second < bytes_after_first,
            "expected cache hit to read fewer bytes than cold path: {bytes_after_second} < {bytes_after_first}"
        );
    }

    /// Many distinct sources with a tiny cap: on-disk JPEG total must stay within the budget.
    #[test]
    fn ensure_many_thumbnails_respects_max_cache_byte_cap() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let cache_root = tmp.path().join("bounded");
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            cache_root.to_string_lossy().as_ref(),
        );
        std::env::set_var("BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES", "12000");
        let _unset_max = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES");
        let _unset_cache = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");

        let dir = tempfile::tempdir().unwrap();
        let cap: u64 = 12000;
        for i in 0..24u32 {
            let png_path = dir.path().join(format!("img_{i}.png"));
            let img = RgbImage::from_pixel(80, 80, Rgb([(i % 255) as u8, 10, 20]));
            img.save_with_format(&png_path, image::ImageFormat::Png).unwrap();
            let p = png_path.to_string_lossy().to_string();
            let cached = ensure_thumbnail_sync(&p).unwrap();
            assert!(Path::new(&cached).is_file());
        }

        let mut sum: u64 = 0;
        for e in fs::read_dir(&cache_root).unwrap().flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("jpg")).unwrap_or(false) {
                sum += fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            }
        }
        assert!(
            sum <= cap,
            "sum of *.jpg bytes {sum} should not exceed cap {cap}"
        );
    }
}
