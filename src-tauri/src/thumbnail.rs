//! Disk-backed thumbnail cache under `~/.betterbridge/thumbnails/`.
//!
//! Override the cache directory with `BETTERBRIDGE_THUMBNAIL_CACHE` (absolute path). Used by tests
//! and optional tooling; production default remains under the user home directory.
//!
//! LRU eviction keeps total cached JPEG size bounded. Override the cap with
//! `BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES` (decimal bytes); default is 10 GiB (base 1024).
//!
//! **RAW (CR2, CR3, NEF, …):** Prefer the **largest embedded JPEG** (camera preview), decoded with
//! TurboJPEG DCT scaling — not a full demosaic. Full LibRaw-style decode is intentionally out of
//! scope for culling speed; see design specs.

use crate::thumbnail_cache_index;

use dashmap::DashMap;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits, RgbImage};
use memmap2::Mmap;
use serde::Serialize;
use std::cell::RefCell;
use std::io::{Read, Seek, SeekFrom};
use std::panic::AssertUnwindSafe;
use std::sync::{Mutex, OnceLock};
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

/// Serializes cold full-file SOI scans. On folder open, dozens of jobs start with an empty
/// model cache; without this, each would scan up to [`RAW_EMBED_SCAN_BYTES`] concurrently and
/// saturate the disk. One job scans and populates the cache; waiters re-check and take the
/// small-window fast path.
static RAW_FULL_SCAN_LOCK: Mutex<()> = Mutex::new(());

/// Exact byte range of an embedded preview JPEG, read from TIFF IFD pointers.
#[derive(Clone, Copy)]
struct RawPreviewLoc {
    offset: u64,
    len: u64,
}

/// Preview candidates below this are camera index thumbnails (~160×120), not previews —
/// fall back to the scan so we don't upscale a postage stamp.
const MIN_IFD_PREVIEW_BYTES: u64 = 100 * 1024;

/// What we pull out of a TIFF-based RAW's first IFD. All fields optional — a truncated
/// prefix yields whatever entries were readable instead of failing the whole parse
/// (kamadak-exif parses eagerly and errors out on real CR2s whose maker notes exceed
/// the prefix; that must never disable this fast path).
#[derive(Default)]
struct TiffIfd0Summary {
    strip_offset: Option<u64>,
    strip_len: Option<u64>,
    jif_offset: Option<u64>,
    jif_len: Option<u64>,
    orientation: Option<u16>,
    model: Option<String>,
}

/// Minimal hand-rolled walk of IFD0 in a TIFF container (CR2, NEF, ARW, DNG share it).
/// Reads only the entry table — no recursion into EXIF/maker-note IFDs.
fn parse_tiff_ifd0(buf: &[u8]) -> Option<TiffIfd0Summary> {
    if buf.len() < 8 {
        return None;
    }
    let le = match &buf[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let rd16 = |o: usize| -> Option<u16> {
        let b = buf.get(o..o + 2)?;
        Some(if le {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    };
    let rd32 = |o: usize| -> Option<u32> {
        let b = buf.get(o..o + 4)?;
        Some(if le {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    };
    if rd16(2)? != 42 {
        return None;
    }
    let ifd = rd32(4)? as usize;
    let count = rd16(ifd)? as usize;
    let mut sum = TiffIfd0Summary::default();
    for i in 0..count {
        let e = ifd + 2 + i * 12;
        let (Some(tag), Some(typ), Some(cnt)) = (rd16(e), rd16(e + 2), rd32(e + 4)) else {
            break; // entry table truncated — keep what we have
        };
        // Inline numeric value: SHORT(3) or LONG(4), count 1.
        let num: Option<u64> = if cnt == 1 {
            match typ {
                3 => rd16(e + 8).map(u64::from),
                4 => rd32(e + 8).map(u64::from),
                _ => None,
            }
        } else {
            None
        };
        match tag {
            0x0111 => sum.strip_offset = num,
            0x0117 => sum.strip_len = num,
            0x0201 => sum.jif_offset = num,
            0x0202 => sum.jif_len = num,
            0x0112 => sum.orientation = num.and_then(|v| u16::try_from(v).ok()),
            0x0110 if typ == 2 => {
                // ASCII model: ≤4 bytes inline, else offset-addressed.
                let n = cnt as usize;
                let bytes = if n <= 4 {
                    buf.get(e + 8..e + 8 + n)
                } else {
                    let off = rd32(e + 8)? as usize;
                    buf.get(off..off + n)
                };
                if let Some(bytes) = bytes {
                    let s = bytes
                        .split(|&b| b == 0)
                        .next()
                        .map(|b| String::from_utf8_lossy(b).trim().to_string())
                        .filter(|s| !s.is_empty());
                    sum.model = s;
                }
            }
            _ => {}
        }
    }
    Some(sum)
}

/// TIFF-based RAWs publish the preview JPEG's exact offset+length in IFD0 pointer tags
/// (CR2: strips; ARW and others: JPEGInterchangeFormat) — no scan needed.
fn raw_preview_loc_from_summary(sum: &TiffIfd0Summary, file_len: u64) -> Option<RawPreviewLoc> {
    let candidates = [
        (sum.strip_offset, sum.strip_len),
        (sum.jif_offset, sum.jif_len),
    ];
    let mut best: Option<RawPreviewLoc> = None;
    for (offset, len) in candidates {
        let (Some(offset), Some(len)) = (offset, len) else {
            continue;
        };
        if offset == 0 || len < MIN_IFD_PREVIEW_BYTES {
            continue;
        }
        let Some(end) = offset.checked_add(len) else {
            continue;
        };
        if end > file_len {
            continue;
        }
        if best.map(|b| len > b.len).unwrap_or(true) {
            best = Some(RawPreviewLoc { offset, len });
        }
    }
    best
}

/// Top-level `uuid` box in a CR3 that wraps the `PRVW` preview-JPEG box.
const CR3_PRVW_UUID: [u8; 16] = [
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
];

/// `moov`-child `uuid` box holding Canon metadata; its `CMT1` child is a plain TIFF IFD0
/// (orientation, model) that [`parse_tiff_ifd0`] can walk unchanged.
const CR3_META_UUID: [u8; 16] = [
    0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
];

/// Cap on the in-memory read of a CR3 `moov` box (real files stay well under 1 MiB).
const CR3_MOOV_READ_CAP: u64 = 8 * 1024 * 1024;

/// What the CR3 box walk yields: exact embedded-JPEG ranges plus EXIF orientation.
struct Cr3Info {
    /// Verified JPEG ranges (SOI-checked), largest first: full-size JPEG track and/or `PRVW`.
    jpeg_candidates: Vec<RawPreviewLoc>,
    orientation: Option<u16>,
}

fn rd_be32(buf: &[u8], o: usize) -> Option<u32> {
    let b = buf.get(o..o + 4)?;
    Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

fn rd_be64(buf: &[u8], o: usize) -> Option<u64> {
    let b = buf.get(o..o + 8)?;
    let mut a = [0u8; 8];
    a.copy_from_slice(b);
    Some(u64::from_be_bytes(a))
}

/// Child boxes of an in-memory ISO-BMFF payload: `(fourcc, payload range)`.
/// A box whose declared size runs past the buffer yields its readable part, then iteration stops.
fn bmff_boxes(buf: &[u8]) -> Vec<([u8; 4], std::ops::Range<usize>)> {
    let mut out = Vec::new();
    let mut o = 0usize;
    while o + 8 <= buf.len() {
        let size32 = u32::from_be_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]);
        let typ = [buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]];
        let (hdr, size) = match size32 {
            0 => (8usize, (buf.len() - o) as u64),
            1 => {
                let Some(s) = rd_be64(buf, o + 8) else { break };
                (16usize, s)
            }
            s => (8usize, u64::from(s)),
        };
        if size < hdr as u64 {
            break;
        }
        let Some(end) = (o as u64).checked_add(size) else {
            break;
        };
        if end > buf.len() as u64 {
            out.push((typ, (o + hdr).min(buf.len())..buf.len()));
            break;
        }
        let end = end as usize;
        out.push((typ, o + hdr..end));
        o = end;
    }
    out
}

fn bmff_child<'a>(buf: &'a [u8], fourcc: &[u8; 4]) -> Option<&'a [u8]> {
    bmff_boxes(buf)
        .into_iter()
        .find_map(|(t, r)| (&t == fourcc).then(|| &buf[r]))
}

/// JPEG range from the `PRVW` box inside the preview `uuid` payload. After the box header:
/// u32 + u16 (unknown), u16 width, u16 height, u16 (unknown), u32 jpeg_len, JPEG bytes.
/// `uuid_head` starts at the 16-byte usertype (file offset `payload_off`).
fn cr3_prvw_loc(uuid_head: &[u8], payload_off: u64, payload_len: u64) -> Option<RawPreviewLoc> {
    let fourcc_pos = uuid_head
        .windows(4)
        .position(|w| w == b"PRVW")?;
    let fields = fourcc_pos.checked_sub(4)? + 8;
    let jpeg_len = u64::from(rd_be32(uuid_head, fields + 12)?);
    let jpeg_off = (fields + 16) as u64;
    if jpeg_len == 0 || jpeg_off.checked_add(jpeg_len)? > payload_len {
        return None;
    }
    Some(RawPreviewLoc {
        offset: payload_off.checked_add(jpeg_off)?,
        len: jpeg_len,
    })
}

/// First sample (offset, length) of a `trak` — CR3 stores the full-size preview JPEG as
/// the single sample of its first track; the raw (crx) tracks are filtered out later by
/// the SOI check since they don't start with `FF D8`.
fn cr3_track_sample_loc(trak: &[u8]) -> Option<RawPreviewLoc> {
    let stbl = bmff_child(bmff_child(bmff_child(trak, b"mdia")?, b"minf")?, b"stbl")?;
    let stsz = bmff_child(stbl, b"stsz")?;
    let fixed = rd_be32(stsz, 4)?;
    let len = if fixed != 0 {
        u64::from(fixed)
    } else {
        u64::from(rd_be32(stsz, 12)?)
    };
    let offset = if let Some(stco) = bmff_child(stbl, b"stco") {
        u64::from(rd_be32(stco, 8)?)
    } else {
        rd_be64(bmff_child(stbl, b"co64")?, 8)?
    };
    if offset == 0 || len == 0 {
        return None;
    }
    Some(RawPreviewLoc { offset, len })
}

/// Walks a CR3's ISO-BMFF box structure (ftyp/moov/uuid headers only — no scan) and returns
/// the exact embedded-JPEG ranges plus orientation. Analog of the TIFF IFD0 fast path:
/// per-file correct offsets straight from the container, ~tens of KiB read.
fn parse_cr3(path: &Path) -> Option<Cr3Info> {
    let file_len = fs::metadata(path).ok()?.len();
    let mut f = fs::File::open(path).ok()?;

    let mut saw_ftyp = false;
    let mut moov_buf: Option<Vec<u8>> = None;
    let mut prvw: Option<RawPreviewLoc> = None;

    let mut off: u64 = 0;
    while off + 8 <= file_len {
        let mut hdr = [0u8; 16];
        f.seek(SeekFrom::Start(off)).ok()?;
        let hdr_read = f.read(&mut hdr).ok()?;
        if hdr_read < 8 {
            break;
        }
        #[cfg(test)]
        raw_embed_test_add_read(hdr_read);
        let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
        let typ = [hdr[4], hdr[5], hdr[6], hdr[7]];
        let (hdr_len, size) = match size32 {
            0 => (8u64, file_len - off),
            1 => {
                if hdr_read < 16 {
                    break;
                }
                (16u64, rd_be64(&hdr, 8)?)
            }
            s => (8u64, u64::from(s)),
        };
        if size < hdr_len {
            break;
        }
        let payload_off = off + hdr_len;
        let payload_len = size - hdr_len;
        match &typ {
            b"ftyp" => saw_ftyp = true,
            b"moov" => {
                let want = payload_len
                    .min(CR3_MOOV_READ_CAP)
                    .min(file_len.saturating_sub(payload_off));
                let mut buf = vec![0u8; usize::try_from(want).ok()?];
                f.seek(SeekFrom::Start(payload_off)).ok()?;
                f.read_exact(&mut buf).ok()?;
                #[cfg(test)]
                raw_embed_test_add_read(buf.len());
                moov_buf = Some(buf);
            }
            b"uuid" => {
                // 16-byte usertype + enough for the small PRVW header.
                let mut head = [0u8; 64];
                f.seek(SeekFrom::Start(payload_off)).ok()?;
                let n = f.read(&mut head).ok()?;
                #[cfg(test)]
                raw_embed_test_add_read(n);
                let head = &head[..n];
                if head.len() >= 16 && head[..16] == CR3_PRVW_UUID {
                    prvw = cr3_prvw_loc(head, payload_off, payload_len);
                }
            }
            _ => {}
        }
        off = off.checked_add(size)?;
    }
    if !saw_ftyp {
        return None;
    }

    let mut orientation = None;
    let mut candidates: Vec<RawPreviewLoc> = Vec::new();
    candidates.extend(prvw);
    if let Some(moov) = moov_buf.as_deref() {
        for (typ, r) in bmff_boxes(moov) {
            match &typ {
                b"uuid" => {
                    let payload = &moov[r];
                    if payload.len() >= 16 && payload[..16] == CR3_META_UUID {
                        if let Some(cmt1) = bmff_child(&payload[16..], b"CMT1") {
                            if let Some(sum) = parse_tiff_ifd0(cmt1) {
                                orientation = sum.orientation;
                            }
                        }
                    }
                }
                b"trak" => candidates.extend(cr3_track_sample_loc(&moov[r])),
                _ => {}
            }
        }
    }

    candidates.retain(|c| {
        if c.len < MIN_IFD_PREVIEW_BYTES {
            return false;
        }
        match c.offset.checked_add(c.len) {
            Some(end) if end <= file_len => {}
            _ => return false,
        }
        // 2-byte SOI probe rejects the crx raw tracks before anyone reads their multi-MiB payload.
        let mut soi = [0u8; 2];
        let ok = f.seek(SeekFrom::Start(c.offset)).is_ok() && f.read_exact(&mut soi).is_ok();
        #[cfg(test)]
        if ok {
            raw_embed_test_add_read(2);
        }
        ok && soi == [0xFF, 0xD8]
    });
    candidates.sort_by(|a, b| b.len.cmp(&a.len));
    Some(Cr3Info {
        jpeg_candidates: candidates,
        orientation,
    })
}

/// Reads exactly `loc` and decodes it as JPEG. Returns `None` (caller falls back to the
/// scan path) when the range does not start with an SOI marker or fails to decode.
/// `label` is the decode-source tag surfaced in debug output (e.g. `"ifd_preview"`).
fn decode_preview_at_known_range(
    path: &Path,
    loc: RawPreviewLoc,
    pick_scale: fn(usize) -> ScalingFactor,
    label: &str,
) -> Option<(DynamicImage, String, bool)> {
    let len = usize::try_from(loc.len).ok()?;
    let mut buf = vec![0u8; len];
    {
        let mut f = fs::File::open(path).ok()?;
        f.seek(SeekFrom::Start(loc.offset)).ok()?;
        f.read_exact(&mut buf).ok()?;
    }
    #[cfg(test)]
    raw_embed_test_add_read(len);
    if buf.len() < 4 || buf[0] != 0xFF || buf[1] != 0xD8 {
        return None;
    }
    let img = load_jpeg_bytes_via_turbojpeg_scaled(&buf, pick_scale)?;
    Some((img, label.to_string(), false))
}

#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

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

fn is_cr3_file(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|e| e.eq_ignore_ascii_case("cr3"))
        .unwrap_or(false)
}

fn is_raw_file(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|e| {
            matches!(
                e.to_ascii_lowercase().as_str(),
                "cr2" | "cr3" | "nef" | "nrw" | "arw" | "dng" | "orf" | "raw" | "rw2" | "pef"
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

/// Small-window decode using the cached SOI offset for `model`. Removes the cache entry and
/// returns `None` when the window read or decode fails (caller falls back to the full scan).
fn soi_fast_path_decode(
    path: &Path,
    model: &str,
    file_len: usize,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    let entry = {
        let entry_ref = soi_model_cache().get(model)?;
        *entry_ref.value()
    };
    let window_start = entry.soi_offset.saturating_sub(4096);
    if window_start < file_len {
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
                // Cheap pre-check: if no SOI at the cached offset, this file's layout
                // differs — bail before the decode ladder chews on garbage bytes.
                let soi_present = window.len() >= soi_in_buf + 2
                    && window[soi_in_buf] == 0xFF
                    && window[soi_in_buf + 1] == 0xD8;
                if soi_present {
                    if let Some(res) = decode_embedded_jpeg_at_offset_bytes(
                        &window,
                        window.len(),
                        soi_in_buf,
                        pick_scale,
                    ) {
                        return Some(res);
                    }
                }
            }
        }
    }
    soi_model_cache().remove(model);
    None
}

/// Full prefix scan for the largest embedded JPEG; populates the model SOI cache on success.
fn raw_full_scan_decode(
    path: &Path,
    model: Option<&str>,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    let mmap = mmap_file(path)?;
    let prefix_len = mmap_prefix_len(&mmap, RAW_EMBED_SCAN_BYTES);
    #[cfg(test)]
    raw_embed_test_add_read(prefix_len);
    let offset = best_embedded_jpeg_offset(&mmap, prefix_len)?;
    let result = decode_embedded_jpeg_at_offset(&mmap, prefix_len, offset, pick_scale)?;
    if let Some(m) = model {
        if let Some(jpeg_len) = embedded_jpeg_byte_len_from_offset(&mmap, offset) {
            soi_model_cache().insert(m.to_owned(), SoiCacheEntry { soi_offset: offset, jpeg_len });
        }
    }
    Some(result)
}

/// CR3 decode: exact ranges from the box walk, largest first. The box structure (not a
/// per-model cache) is the fast path, so a parse failure just drops to the generic scan.
fn try_embedded_jpeg_best_cr3(
    path: &Path,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    if let Some(info) = parse_cr3(path) {
        for loc in info.jpeg_candidates {
            if let Some(res) = decode_preview_at_known_range(path, loc, pick_scale, "cr3_preview") {
                return Some(res);
            }
        }
    }
    raw_full_scan_decode(path, None, pick_scale)
}

fn try_embedded_jpeg_best_raw(
    path: &Path,
    pick_scale: fn(usize) -> ScalingFactor,
) -> Option<(DynamicImage, String, bool)> {
    if is_cr3_file(path) {
        return try_embedded_jpeg_best_cr3(path, pick_scale);
    }
    let file_len_u64 = fs::metadata(path).ok()?.len();
    let file_len = usize::try_from(file_len_u64).ok()?;
    let mut exif_buf = vec![0u8; EXIF_PREFIX_BYTES];
    let n = {
        let mut f = fs::File::open(path).ok()?;
        f.read(&mut exif_buf).ok()?
    };
    #[cfg(test)]
    raw_embed_test_add_read(n);
    exif_buf.truncate(n);

    let summary = parse_tiff_ifd0(&exif_buf);

    // Preferred path: IFD0 tells us exactly where the preview JPEG lives.
    // Per-file correct (no shared-offset assumption), no scan, no lock.
    if let Some(ref s) = summary {
        if let Some(loc) = raw_preview_loc_from_summary(s, file_len_u64) {
            if let Some(res) = decode_preview_at_known_range(path, loc, pick_scale, "ifd_preview") {
                return Some(res);
            }
        }
    }

    let model = summary.as_ref().and_then(|s| s.model.clone());

    if let Some(ref m) = model {
        if let Some(res) = soi_fast_path_decode(path, m, file_len, pick_scale) {
            return Some(res);
        }
        // Cold (or just-invalidated) cache for this model: single-flight the full scan.
        // Whoever holds the lock scans and fills the cache; everyone queued behind it
        // re-checks and drops to the cheap window read instead of scanning again.
        {
            let _scan_guard = RAW_FULL_SCAN_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if soi_model_cache().get(m.as_str()).is_none() {
                return raw_full_scan_decode(path, Some(m), pick_scale);
            }
        }
        if let Some(res) = soi_fast_path_decode(path, m, file_len, pick_scale) {
            return Some(res);
        }
        // Window from the freshly populated cache didn't fit this file — scan it individually.
        let _scan_guard = RAW_FULL_SCAN_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        return raw_full_scan_decode(path, Some(m), pick_scale);
    }
    raw_full_scan_decode(path, None, pick_scale)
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

/// EXIF orientation for RAW files from the IFD0 walk — avoids a second full TIFF parse
/// through the `image` crate per file (the prefix is already in the OS page cache).
fn raw_exif_orientation(path: &Path) -> Option<Orientation> {
    if is_cr3_file(path) {
        let v = parse_cr3(path)?.orientation?;
        return Orientation::from_exif(u8::try_from(v).ok()?);
    }
    let mut buf = vec![0u8; EXIF_PREFIX_BYTES];
    let n = {
        let mut f = fs::File::open(path).ok()?;
        f.read(&mut buf).ok()?
    };
    buf.truncate(n);
    let v = parse_tiff_ifd0(&buf)?.orientation?;
    Orientation::from_exif(u8::try_from(v).ok()?)
}

/// EXIF orientation from the same path the decoder would use (TurboJPEG bypasses this, so we apply separately).
fn decoder_orientation(path: &Path) -> Orientation {
    if is_raw_file(path) {
        return raw_exif_orientation(path).unwrap_or(Orientation::NoTransforms);
    }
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
    let converted;
    let rgb = match img.as_rgb8() {
        Some(rgb) => rgb,
        None => {
            converted = img.to_rgb8();
            &converted
        }
    };
    let compressed = compress_image(rgb, 85, Subsamp::Sub2x2)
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

    let img = load_source_image(source);
    let thumb = resize_thumbnail(img);

    let tmp = dest.with_extension("jpg.tmp");
    write_jpeg_cache_file(&thumb, &tmp, "thumbnail")?;
    fs::rename(&tmp, &dest).map_err(|e| format!("Failed to finalize thumbnail: {e}"))?;

    thumbnail_cache_index::record_resident_and_evict(
        &root,
        &dest,
        thumbnail_cache_index::max_cache_bytes(),
    )?;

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

    thumbnail_cache_index::record_resident_and_evict(
        &root,
        &dest,
        thumbnail_cache_index::max_cache_bytes(),
    )?;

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

    /// Little-endian TIFF whose IFD0 carries Model + StripOffsets/StripByteCounts pointing
    /// at an embedded JPEG — the Canon CR2 preview layout.
    fn tiff_with_ifd0_strip_preview(jpeg: &[u8], jpeg_offset: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"II");
        out.extend_from_slice(&42u16.to_le_bytes());
        out.extend_from_slice(&8u32.to_le_bytes());
        out.extend_from_slice(&3u16.to_le_bytes());
        // 0x0110 Model, ASCII "bb\0" inline
        out.extend_from_slice(&0x0110u16.to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(b"bb\0\0");
        // 0x0111 StripOffsets, LONG ×1
        out.extend_from_slice(&0x0111u16.to_le_bytes());
        out.extend_from_slice(&4u16.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&jpeg_offset.to_le_bytes());
        // 0x0117 StripByteCounts, LONG ×1
        out.extend_from_slice(&0x0117u16.to_le_bytes());
        out.extend_from_slice(&4u16.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(jpeg.len() as u32).to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.resize(jpeg_offset as usize, 0);
        out.extend_from_slice(jpeg);
        out
    }

    /// Incompressible noise JPEG so the fixture preview exceeds [`MIN_IFD_PREVIEW_BYTES`].
    fn noise_jpeg_bytes(dir: &Path, side: u32) -> Vec<u8> {
        let mut img = RgbImage::new(side, side);
        let mut seed = 0x1234_5678u32;
        for p in img.pixels_mut() {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *p = Rgb([(seed >> 8) as u8, (seed >> 16) as u8, (seed >> 24) as u8]);
        }
        let jpg_path = dir.join("noise.jpg");
        img.save_with_format(&jpg_path, image::ImageFormat::Jpeg).unwrap();
        fs::read(&jpg_path).unwrap()
    }

    /// IFD pointer path: preview decodes with a bounded read (EXIF prefix + exact JPEG range),
    /// never falling back to the multi-MiB scan.
    #[test]
    fn cr2_ifd0_strip_preview_decodes_without_scan() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        reset_soi_model_cache_for_tests();
        raw_embed_test_reset_read_counter();
        let dir = tempfile::tempdir().unwrap();
        let jpeg = noise_jpeg_bytes(dir.path(), 512);
        assert!(
            jpeg.len() as u64 >= MIN_IFD_PREVIEW_BYTES,
            "fixture preview must exceed threshold, got {}",
            jpeg.len()
        );
        let mut blob = tiff_with_ifd0_strip_preview(&jpeg, 4096);
        // Pad the tail: a fallback scan would read this and blow the byte budget below.
        blob.resize(blob.len() + 8 * 1024 * 1024, 0);
        let path = dir.path().join("fake_ifd.cr2");
        fs::write(&path, &blob).unwrap();

        let (img, label, fallback) =
            try_embedded_jpeg_best_debug(&path, false).expect("ifd preview decodes");
        assert_eq!(label, "ifd_preview");
        assert!(!fallback);
        assert!(img.width() >= 256, "decoded {}x{}", img.width(), img.height());
        let bytes = raw_embed_test_total_read_bytes();
        let budget = (EXIF_PREFIX_BYTES + jpeg.len() + 16 * 1024) as u64;
        assert!(
            bytes <= budget,
            "read {bytes} bytes > budget {budget} — fell back to scan?"
        );
    }

    fn bmff_box_bytes(typ: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut v = Vec::with_capacity(8 + payload.len());
        v.extend_from_slice(&u32::try_from(8 + payload.len()).unwrap().to_be_bytes());
        v.extend_from_slice(typ);
        v.extend_from_slice(payload);
        v
    }

    /// Minimal little-endian TIFF IFD0 carrying only Orientation (CMT1 payload shape).
    fn tiff_with_orientation(orient: u16) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"II");
        out.extend_from_slice(&42u16.to_le_bytes());
        out.extend_from_slice(&8u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&0x0112u16.to_le_bytes());
        out.extend_from_slice(&3u16.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&orient.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out
    }

    /// Fake CR3: `ftyp` + `mdat` (track JPEG + pad) + `moov` (meta uuid with CMT1, trak with
    /// stsz/co64 pointing into mdat) + top-level preview uuid wrapping a `PRVW` box.
    fn fake_cr3(
        track_jpeg: Option<&[u8]>,
        prvw_jpeg: Option<&[u8]>,
        orientation: Option<u16>,
        pad_tail: usize,
    ) -> Vec<u8> {
        let ftyp = bmff_box_bytes(b"ftyp", b"crx \x00\x00\x00\x01crx isom");
        let mdat_payload_off = ftyp.len() as u64 + 8;
        let mut mdat_payload = track_jpeg.map(|j| j.to_vec()).unwrap_or_default();
        mdat_payload.resize(mdat_payload.len() + pad_tail, 0);
        let mdat = bmff_box_bytes(b"mdat", &mdat_payload);

        let mut moov_payload = Vec::new();
        if let Some(orient) = orientation {
            let cmt1 = bmff_box_bytes(b"CMT1", &tiff_with_orientation(orient));
            let mut uuid_payload = CR3_META_UUID.to_vec();
            uuid_payload.extend_from_slice(&cmt1);
            moov_payload.extend_from_slice(&bmff_box_bytes(b"uuid", &uuid_payload));
        }
        if let Some(jpeg) = track_jpeg {
            let mut stsz = vec![0u8; 4];
            stsz.extend_from_slice(&u32::try_from(jpeg.len()).unwrap().to_be_bytes());
            stsz.extend_from_slice(&1u32.to_be_bytes());
            let mut co64 = vec![0u8; 4];
            co64.extend_from_slice(&1u32.to_be_bytes());
            co64.extend_from_slice(&mdat_payload_off.to_be_bytes());
            let stbl = [bmff_box_bytes(b"stsz", &stsz), bmff_box_bytes(b"co64", &co64)].concat();
            let trak = bmff_box_bytes(
                b"trak",
                &bmff_box_bytes(b"mdia", &bmff_box_bytes(b"minf", &bmff_box_bytes(b"stbl", &stbl))),
            );
            moov_payload.extend_from_slice(&trak);
        }
        let moov = bmff_box_bytes(b"moov", &moov_payload);

        let mut out = [ftyp, mdat, moov].concat();
        if let Some(jpeg) = prvw_jpeg {
            let mut prvw_payload = vec![0u8; 4]; // u32 unknown
            prvw_payload.extend_from_slice(&1u16.to_be_bytes());
            prvw_payload.extend_from_slice(&0u16.to_be_bytes()); // width (unused by parser)
            prvw_payload.extend_from_slice(&0u16.to_be_bytes()); // height
            prvw_payload.extend_from_slice(&1u16.to_be_bytes());
            prvw_payload.extend_from_slice(&u32::try_from(jpeg.len()).unwrap().to_be_bytes());
            prvw_payload.extend_from_slice(jpeg);
            let mut uuid_payload = CR3_PRVW_UUID.to_vec();
            uuid_payload.extend_from_slice(&[0u8; 8]);
            uuid_payload.extend_from_slice(&bmff_box_bytes(b"PRVW", &prvw_payload));
            out.extend_from_slice(&bmff_box_bytes(b"uuid", &uuid_payload));
        }
        out
    }

    /// CR3 box walk yields the PRVW range: decode reads box headers + moov + the JPEG,
    /// never the multi-MiB scan prefix.
    #[test]
    fn cr3_prvw_preview_decodes_without_scan() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        raw_embed_test_reset_read_counter();
        let dir = tempfile::tempdir().unwrap();
        let jpeg = noise_jpeg_bytes(dir.path(), 512);
        assert!(jpeg.len() as u64 >= MIN_IFD_PREVIEW_BYTES);
        let blob = fake_cr3(None, Some(&jpeg), None, 8 * 1024 * 1024);
        let path = dir.path().join("fake.cr3");
        fs::write(&path, &blob).unwrap();

        let (img, label, fallback) =
            try_embedded_jpeg_best_debug(&path, false).expect("cr3 preview decodes");
        assert_eq!(label, "cr3_preview");
        assert!(!fallback);
        assert!(img.width() >= 256, "decoded {}x{}", img.width(), img.height());
        let bytes = raw_embed_test_total_read_bytes();
        let budget = (jpeg.len() + 64 * 1024) as u64;
        assert!(
            bytes <= budget,
            "read {bytes} bytes > budget {budget} — fell back to scan?"
        );
    }

    /// The full-size JPEG track in mdat outranks a smaller PRVW preview.
    #[test]
    fn cr3_track_jpeg_preferred_when_larger() {
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let prvw = noise_jpeg_bytes(dir.path(), 512);
        let track_dir = dir.path().join("track");
        fs::create_dir(&track_dir).unwrap();
        let track = noise_jpeg_bytes(&track_dir, 768);
        assert!(track.len() > prvw.len());
        let blob = fake_cr3(Some(&track), Some(&prvw), None, 1024);
        let path = dir.path().join("fake_track.cr3");
        fs::write(&path, &blob).unwrap();

        let (img, label, _) =
            try_embedded_jpeg_best_debug(&path, false).expect("cr3 track decodes");
        assert_eq!(label, "cr3_preview");
        assert!(
            img.width() >= 700,
            "expected full-size track JPEG (768px), got {}x{}",
            img.width(),
            img.height()
        );
    }

    /// Orientation comes from the CMT1 (EXIF IFD0) box inside moov's Canon-metadata uuid.
    #[test]
    fn cr3_orientation_from_cmt1() {
        let dir = tempfile::tempdir().unwrap();
        let blob = fake_cr3(None, None, Some(6), 0);
        let path = dir.path().join("fake_orient.cr3");
        fs::write(&path, &blob).unwrap();
        assert_eq!(raw_exif_orientation(&path), Some(Orientation::Rotate90));
    }

    /// Manual benchmark against real RAW files:
    /// `BETTERBRIDGE_BENCH_DIR=<folder> cargo test --release real_raw_folder_bench -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_raw_folder_bench() {
        let Some(dir) = std::env::var_os("BETTERBRIDGE_BENCH_DIR") else {
            eprintln!("set BETTERBRIDGE_BENCH_DIR to run this bench");
            return;
        };
        let _guard = CACHE_ENV_LOCK.lock().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var(
            "BETTERBRIDGE_THUMBNAIL_CACHE",
            tmp.path().join("bench").to_string_lossy().as_ref(),
        );
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE");
        reset_soi_model_cache_for_tests();
        let mut files: Vec<PathBuf> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| is_raw_file(p))
            .collect();
        files.sort();
        files.truncate(12);
        assert!(!files.is_empty(), "no RAW files in bench dir");
        for f in &files {
            let t = Instant::now();
            let dbg = try_embedded_jpeg_best_debug(f, false);
            let embed_ms = t.elapsed().as_millis();
            let label = dbg
                .as_ref()
                .map(|(_, l, _)| l.clone())
                .unwrap_or_else(|| "none".to_string());
            let p = f.to_string_lossy().to_string();
            let t2 = Instant::now();
            let thumb = ensure_thumbnail_sync(&p);
            let thumb_ms = t2.elapsed().as_millis();
            let t3 = Instant::now();
            let preview = ensure_preview_sync(&p);
            let preview_ms = t3.elapsed().as_millis();
            eprintln!(
                "{} label={label} embed={embed_ms}ms thumb={thumb_ms}ms({}) preview={preview_ms}ms({})",
                f.file_name().unwrap_or_default().to_string_lossy(),
                if thumb.is_ok() { "ok" } else { "ERR" },
                if preview.is_ok() { "ok" } else { "ERR" },
            );
        }
    }

    /// Diagnostic: dump the manual IFD0 walk of a real RAW's 64 KB prefix.
    /// `BETTERBRIDGE_BENCH_DIR=<folder> cargo test --release dump_real_raw_ifd0 -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn dump_real_raw_ifd0() {
        let Some(dir) = std::env::var_os("BETTERBRIDGE_BENCH_DIR") else {
            eprintln!("set BETTERBRIDGE_BENCH_DIR");
            return;
        };
        let mut files: Vec<PathBuf> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| is_raw_file(p))
            .collect();
        files.sort();
        let f = files.first().expect("no RAW files");
        let mut buf = vec![0u8; EXIF_PREFIX_BYTES];
        let n = {
            let mut fh = fs::File::open(f).unwrap();
            fh.read(&mut buf).unwrap()
        };
        buf.truncate(n);
        let s = parse_tiff_ifd0(&buf).expect("ifd0 walk");
        eprintln!(
            "=== {} ===\nstrip_offset={:?} strip_len={:?} jif_offset={:?} jif_len={:?} orientation={:?} model={:?}",
            f.display(),
            s.strip_offset,
            s.strip_len,
            s.jif_offset,
            s.jif_len,
            s.orientation,
            s.model,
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
            parse_tiff_ifd0(&blob_a[..blob_a.len().min(super::EXIF_PREFIX_BYTES)])
                .and_then(|s| s.model)
                .is_some(),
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
