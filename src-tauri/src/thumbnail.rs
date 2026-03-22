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

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits, RgbImage};
use std::io::{Read, Seek, SeekFrom};
use std::panic::AssertUnwindSafe;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use turbojpeg::{
    read_header as tj_read_header, Decompressor, Image as TjImage, PixelFormat, ScalingFactor,
};

/// Longest edge for generated thumbnails (grid-friendly; ~2× prior 256 for sharper filmstrip on hidpi).
const THUMB_MAX: u32 = 512;

/// Main viewer: bounded JPEG so the webview never decodes full-res originals.
const PREVIEW_MAX: u32 = 1920;

/// First bytes read to locate embedded JPEGs in RAW containers (Canon previews often sit within ~16–32 MiB).
const RAW_EMBED_SCAN_BYTES: usize = 32 * 1024 * 1024;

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

/// Serializes SQLite index updates + eviction with concurrent `spawn_blocking` thumbnail jobs.
static THUMBNAIL_CACHE_BOOKKEEPING: Mutex<()> = Mutex::new(());

fn cache_bookkeeping<F>(root: &Path, f: F) -> Result<(), String>
where
    F: FnOnce(&rusqlite::Connection) -> Result<(), String>,
{
    let _guard = THUMBNAIL_CACHE_BOOKKEEPING
        .lock()
        .map_err(|_| "Thumbnail cache lock poisoned".to_string())?;
    let conn = thumbnail_cache_index::open_index(root)?;
    f(&conn)
}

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
    let h = Sha256::digest(payload.as_bytes());
    Ok(format!("{h:x}"))
}

fn read_file_prefix(path: &Path, max: usize) -> Option<Vec<u8>> {
    let mut f = fs::File::open(path).ok()?;
    let meta = f.metadata().ok()?;
    let len = meta.len() as usize;
    let take = len.min(max);
    let mut buf = vec![0u8; take];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    Some(buf)
}

fn read_file_from_offset(path: &Path, start: usize) -> Option<Vec<u8>> {
    read_file_from_offset_limited(path, start, MAX_RAW_SUFFIX_READ_BYTES)
}

/// Reads at most `max_len` bytes from `start` (for embedded JPEG suffix after the scan prefix).
fn read_file_from_offset_limited(path: &Path, start: usize, max_len: usize) -> Option<Vec<u8>> {
    let mut f = fs::File::open(path).ok()?;
    let file_len = f.metadata().ok()?.len() as usize;
    if start >= file_len {
        return None;
    }
    f.seek(SeekFrom::Start(start as u64)).ok()?;
    let take = (file_len - start).min(max_len);
    if take == 0 {
        return None;
    }
    let mut buf = vec![0u8; take];
    f.read_exact(&mut buf).ok()?;
    Some(buf)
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

fn enumerate_jpeg_soi_offsets(data: &[u8]) -> Vec<usize> {
    let mut out = Vec::new();
    for i in memchr::memchr_iter(0xFF, data) {
        if i + 3 > data.len() {
            break;
        }
        if data[i + 1] == 0xD8 && data[i + 2] == 0xFF {
            out.push(i);
        }
    }
    out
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

fn jpeg_dims_at_offset(path: &Path, prefix: &[u8], offset: usize) -> Option<(u32, u32)> {
    if offset + 3 > prefix.len() {
        return None;
    }
    for &len in JPEG_TRY_LENS {
        if offset + len > prefix.len() {
            break;
        }
        let slice = &prefix[offset..offset + len];
        if let Some(d) = jpeg_dims_from_prefix(slice) {
            return Some(d);
        }
    }
    let suffix = read_file_from_offset(path, offset)?;
    jpeg_dims_from_prefix(&suffix)
}

fn best_embedded_jpeg_offset(path: &Path, prefix: &[u8]) -> Option<usize> {
    let mut best: Option<(u64, usize)> = None;
    for off in enumerate_jpeg_soi_offsets(prefix) {
        let Some((w, h)) = jpeg_dims_at_offset(path, prefix, off) else {
            continue;
        };
        let area = (w as u64) * (h as u64);
        if best.map(|b| area > b.0).unwrap_or(true) {
            best = Some((area, off));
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
    let mut dec = Decompressor::new().ok()?;
    dec.set_scaling_factor(scale).ok()?;
    let mut image = TjImage {
        pixels: vec![0u8; 3 * w * h],
        width: w,
        pitch: 3 * w,
        height: h,
        format: PixelFormat::RGB,
    };
    dec.decompress(data, image.as_deref_mut()).ok()?;
    let rgb = RgbImage::from_raw(ww, hh, image.pixels)?;
    Some(DynamicImage::ImageRgb8(rgb))
}

fn decode_embedded_jpeg_at_offset(
    path: &Path,
    prefix: &[u8],
    offset: usize,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<DynamicImage> {
    if offset + 3 > prefix.len() {
        return None;
    }
    for &len in JPEG_TRY_LENS {
        if offset + len > prefix.len() {
            break;
        }
        let slice = &prefix[offset..offset + len];
        if let Some(img) = load_jpeg_bytes_via_turbojpeg_scaled(slice, pick_scale) {
            return Some(img);
        }
    }
    let suffix = read_file_from_offset(path, offset)?;
    if let Some(img) = load_jpeg_bytes_via_turbojpeg_scaled(&suffix, pick_scale) {
        return Some(img);
    }
    let lim = suffix.len().min(MAX_RAW_SUFFIX_READ_BYTES);
    image::load_from_memory(&suffix[..lim]).ok()
}

/// Largest embedded JPEG by header area (avoids Canon’s tiny first thumbnail). TurboJPEG when possible.
fn try_embedded_jpeg_best(path: &Path, for_preview: bool) -> Option<DynamicImage> {
    let prefix = read_file_prefix(path, RAW_EMBED_SCAN_BYTES)?;
    let offset = best_embedded_jpeg_offset(path, &prefix)?;
    let pick_scale = if for_preview {
        jpeg_scale_for_preview
    } else {
        jpeg_scale_for_thumbnail
    };
    decode_embedded_jpeg_at_offset(path, &prefix, offset, pick_scale)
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
    let data = fs::read(path).ok()?;
    load_jpeg_bytes_via_turbojpeg_scaled(&data, pick_scale)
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

fn ensure_thumbnail_sync_impl(source_path: &str) -> Result<String, String> {
    let source = Path::new(source_path);
    if !source.is_file() {
        return Err("Path is not a file".into());
    }

    let key = cache_key(source, THUMB_CACHE_ALG)?;
    let root = cache_root()?;
    let dest = root.join(format!("{key}.jpg"));

    if dest.is_file() {
        cache_bookkeeping(&root, |conn| {
            thumbnail_cache_index::touch_resident(conn, &root, &dest)?;
            thumbnail_cache_index::evict_until_within_cap(conn, &root, thumbnail_cache_index::max_cache_bytes())?;
            Ok(())
        })?;
        return Ok(dest.to_string_lossy().into_owned());
    }

    cache_bookkeeping(&root, |conn| {
        thumbnail_cache_index::delete_row_if_file_missing(conn, &root, &dest)
    })?;

    let img = load_source_image(source);
    let thumb = resize_thumbnail(img);

    let tmp = dest.with_extension("jpg.tmp");
    thumb
        .save_with_format(&tmp, image::ImageFormat::Jpeg)
        .map_err(|e| format!("Failed to write thumbnail: {e}"))?;
    fs::rename(&tmp, &dest).map_err(|e| format!("Failed to finalize thumbnail: {e}"))?;

    cache_bookkeeping(&root, |conn| {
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
        cache_bookkeeping(&root, |conn| {
            thumbnail_cache_index::touch_resident(conn, &root, &dest)?;
            thumbnail_cache_index::evict_until_within_cap(conn, &root, thumbnail_cache_index::max_cache_bytes())?;
            Ok(())
        })?;
        return Ok(dest.to_string_lossy().into_owned());
    }

    cache_bookkeeping(&root, |conn| {
        thumbnail_cache_index::delete_row_if_file_missing(conn, &root, &dest)
    })?;

    let img = load_source_image_preview(source);
    let preview = resize_to_max_edge(img, PREVIEW_MAX);

    let tmp = dest.with_extension("tmp");
    preview
        .save_with_format(&tmp, image::ImageFormat::Jpeg)
        .map_err(|e| format!("Failed to write preview: {e}"))?;
    fs::rename(&tmp, &dest).map_err(|e| format!("Failed to finalize preview: {e}"))?;

    cache_bookkeeping(&root, |conn| {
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
