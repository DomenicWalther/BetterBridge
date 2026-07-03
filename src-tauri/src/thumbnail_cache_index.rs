//! SQLite-backed LRU bookkeeping for files under the thumbnail cache directory (`cache_root`).
//!
//! See [2026-03-22-thumbnail-cache-eviction-design.md](../../../docs/superpowers/specs/2026-03-22-thumbnail-cache-eviction-design.md).
//!
//! Override max bytes with `BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES` (decimal integer, bytes).
//!
//! ## Locking
//!
//! - **Read path** ([`resident_row_exists`], [`open_index_readonly`]): no app-level lock; each call
//!   opens a short-lived read-only SQLite connection. WAL allows concurrent readers while writers run.
//! - **Write path** ([`upsert_resident`] + [`evict_until_within_cap`], and [`touch_resident`] +
//!   [`evict_until_within_cap`] on cache hits): take [`THUMBNAIL_CACHE_BOOKKEEPING`] **write** so
//!   eviction does not race other eviction or upserts. Use [`with_write_lock`] to open one
//!   read/write connection under that guard.
//! - **Updates without eviction** ([`delete_row_if_file_missing`], [`touch_resident`] if used alone):
//!   do not take [`THUMBNAIL_CACHE_BOOKKEEPING`]; use a dedicated [`open_index`] connection. SQLite
//!   serializes writers at the database.

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

/// Default total on-disk budget for JPEG cache files (10 GiB, base 1024).
pub const DEFAULT_MAX_CACHE_BYTES: u64 = 10 * 1024 * 1024 * 1024;

const INDEX_FILENAME: &str = "cache_index.sqlite";

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Max total bytes for cached JPEG files (sum of `size_bytes` in the index). Unset env → [`DEFAULT_MAX_CACHE_BYTES`].
pub fn max_cache_bytes() -> u64 {
    match std::env::var("BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES") {
        Ok(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                return DEFAULT_MAX_CACHE_BYTES;
            }
            t.parse::<u64>().unwrap_or(DEFAULT_MAX_CACHE_BYTES)
        }
        Err(_) => DEFAULT_MAX_CACHE_BYTES,
    }
}

fn index_path(cache_root: &Path) -> PathBuf {
    cache_root.join(INDEX_FILENAME)
}

/// Serializes LRU **writes**: `upsert` / `touch` paired with [`evict_until_within_cap`], and eviction
/// alone. **Do not** take this for read-only checks ([`resident_row_exists`]) or for standalone
/// [`delete_row_if_file_missing`].
///
/// Read-only lookups never acquire this lock; only [`with_write_lock`] takes [`RwLock::blocking_write`]
/// (safe from `spawn_blocking` / blocking threads).
pub static THUMBNAIL_CACHE_BOOKKEEPING: RwLock<()> = RwLock::const_new(());

/// Cached read/write connection + running byte total, keyed by cache root. Opening a
/// connection re-runs pragmas + migration, and `SUM(size_bytes)` over the table per insert
/// is O(rows); doing either per generated thumbnail serializes a folder-open burst.
/// Guarded by [`THUMBNAIL_CACHE_BOOKKEEPING`] (write) at every use site.
struct WriteState {
    root: PathBuf,
    conn: Connection,
    /// `None` = unknown (recomputed on next [`record_resident_and_evict`]); invalidated by
    /// [`with_write_lock`] since arbitrary callers may mutate rows.
    total_bytes: Option<u64>,
}

static WRITE_CONN_CACHE: std::sync::Mutex<Option<WriteState>> = std::sync::Mutex::new(None);

fn lock_write_state() -> std::sync::MutexGuard<'static, Option<WriteState>> {
    WRITE_CONN_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Ensures the cached state matches `cache_root`, (re)opening the connection if not.
fn ensure_write_state<'a>(
    cached: &'a mut Option<WriteState>,
    cache_root: &Path,
) -> Result<&'a mut WriteState, String> {
    let reusable = matches!(&*cached, Some(s) if s.root == cache_root);
    if !reusable {
        *cached = Some(WriteState {
            root: cache_root.to_path_buf(),
            conn: open_index(cache_root)?,
            total_bytes: None,
        });
    }
    Ok(cached.as_mut().expect("state cached above"))
}

/// Opens the index read-only (`SQLITE_OPEN_READ_ONLY`) for `SELECT`-only work. Fails if the index
/// file is missing (callers treating “no DB” as empty should use [`resident_row_exists`] instead).
pub fn open_index_readonly(cache_root: &Path) -> Result<Connection, String> {
    let path = index_path(cache_root);
    let conn = Connection::open_with_flags(
        path.as_path(),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Cannot open thumbnail cache index read-only: {e}"))?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

/// Lock-free existence check: `SELECT` on a short-lived read-only connection (no
/// [`THUMBNAIL_CACHE_BOOKKEEPING`]). Returns `Ok(false)` if the index file does not exist yet.
pub fn resident_row_exists(cache_root: &Path, abs_path: &Path) -> Result<bool, String> {
    if !index_path(cache_root).is_file() {
        return Ok(false);
    }
    let rel = rel_path_for_abs(cache_root, abs_path)?;
    let conn = open_index_readonly(cache_root)?;
    let found = conn
        .query_row(
            "SELECT 1 FROM cache_entries WHERE rel_path = ?1 LIMIT 1",
            [&rel],
            |_| Ok(()),
        )
        .optional()
        .map_err(|e| format!("Cannot query cache index: {e}"))?;
    Ok(found.is_some())
}

/// Runs `f` while holding the write lock used for eviction and insert/touch+evict sequences.
/// Reuses one cached read/write [`Connection`] per cache root (reopened if the root changes).
/// Production hot path uses [`record_resident_and_evict`]; this remains for tests/tooling.
#[cfg_attr(not(test), allow(dead_code))]
pub fn with_write_lock<F, R>(cache_root: &Path, f: F) -> Result<R, String>
where
    F: FnOnce(&Connection) -> Result<R, String>,
{
    let _guard = THUMBNAIL_CACHE_BOOKKEEPING.blocking_write();
    let mut cached = lock_write_state();
    let state = ensure_write_state(&mut cached, cache_root)?;
    // Arbitrary mutations may follow — the running total can no longer be trusted.
    state.total_bytes = None;
    f(&state.conn)
}

/// Hot-path bookkeeping for a freshly written cache JPEG: upsert its row and evict LRU
/// entries when over `max_bytes`. Maintains a running total so no `SUM` runs per file —
/// one `SUM` when the total is unknown (startup / root change / after [`with_write_lock`]).
pub fn record_resident_and_evict(
    cache_root: &Path,
    abs_path: &Path,
    max_bytes: u64,
) -> Result<(), String> {
    let _guard = THUMBNAIL_CACHE_BOOKKEEPING.blocking_write();
    let mut cached = lock_write_state();
    let state = ensure_write_state(&mut cached, cache_root)?;

    let mut total = match state.total_bytes {
        Some(t) => t,
        None => total_tracked_bytes(&state.conn)?,
    };

    let meta = fs::metadata(abs_path).map_err(|e| format!("Cannot stat cache file: {e}"))?;
    let size = meta.len();
    let rel = rel_path_for_abs(cache_root, abs_path)?;
    let old_size: Option<u64> = state
        .conn
        .query_row(
            "SELECT size_bytes FROM cache_entries WHERE rel_path = ?1",
            [&rel],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("Cannot query cache entry: {e}"))?;
    let n = now_unix_secs();
    state
        .conn
        .execute(
            r#"
            INSERT INTO cache_entries (rel_path, size_bytes, last_access_unix)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(rel_path) DO UPDATE SET
              size_bytes = excluded.size_bytes,
              last_access_unix = excluded.last_access_unix
            "#,
            rusqlite::params![rel, size, n],
        )
        .map_err(|e| format!("Cannot upsert cache entry: {e}"))?;
    total = total.saturating_sub(old_size.unwrap_or(0)).saturating_add(size);

    while total > max_bytes {
        let victim: Option<(String, u64)> = state
            .conn
            .query_row(
                "SELECT rel_path, size_bytes FROM cache_entries ORDER BY last_access_unix ASC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("Cannot select LRU cache entry: {e}"))?;
        let Some((victim_rel, victim_size)) = victim else {
            break;
        };
        let abs = cache_root.join(&victim_rel);
        let _ = fs::remove_file(&abs);
        state
            .conn
            .execute("DELETE FROM cache_entries WHERE rel_path = ?1", [&victim_rel])
            .map_err(|e| format!("Cannot delete evicted cache row: {e}"))?;
        total = total.saturating_sub(victim_size);
    }

    state.total_bytes = Some(total);
    Ok(())
}

pub fn open_index(cache_root: &Path) -> Result<Connection, String> {
    let path = index_path(cache_root);
    let conn = Connection::open(&path).map_err(|e| format!("Cannot open thumbnail cache index: {e}"))?;
    conn
        .pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA synchronous = NORMAL;")
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA cache_size = -32000;")
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_millis(5000))
        .map_err(|e| e.to_string())?;
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS cache_entries (
          rel_path TEXT PRIMARY KEY NOT NULL,
          size_bytes INTEGER NOT NULL,
          last_access_unix INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_cache_entries_lru ON cache_entries (last_access_unix);
        "#,
    )
    .map_err(|e| format!("Cannot migrate thumbnail cache index: {e}"))?;
    Ok(conn)
}

fn rel_path_for_abs(cache_root: &Path, abs_path: &Path) -> Result<String, String> {
    let rel = abs_path.strip_prefix(cache_root).map_err(|_| {
        "Cache path is not under cache root".to_string()
    })?;
    if rel.as_os_str().is_empty() {
        return Err("Invalid path".into());
    }
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

fn total_tracked_bytes(conn: &Connection) -> Result<u64, String> {
    let n: u64 = conn
        .query_row("SELECT COALESCE(SUM(size_bytes), 0) FROM cache_entries", [], |row| {
            row.get(0)
        })
        .map_err(|e| format!("Cannot sum cache size: {e}"))?;
    Ok(n)
}

/// Remove index row if present when the file does not exist (stale entry).
pub fn delete_row_if_file_missing(conn: &Connection, cache_root: &Path, abs_path: &Path) -> Result<(), String> {
    if abs_path.is_file() {
        return Ok(());
    }
    let rel = rel_path_for_abs(cache_root, abs_path)?;
    conn.execute("DELETE FROM cache_entries WHERE rel_path = ?1", [&rel])
        .map_err(|e| format!("Cannot delete stale cache row: {e}"))?;
    Ok(())
}

/// Upsert after a JPEG exists at `abs_path` (under `cache_root`).
/// Production hot path uses [`record_resident_and_evict`]; this remains for tests/tooling.
#[cfg_attr(not(test), allow(dead_code))]
pub fn upsert_resident(conn: &Connection, cache_root: &Path, abs_path: &Path) -> Result<(), String> {
    let meta = fs::metadata(abs_path).map_err(|e| format!("Cannot stat cache file: {e}"))?;
    let rel = rel_path_for_abs(cache_root, abs_path)?;
    let n = now_unix_secs();
    let size = meta.len();
    conn.execute(
        r#"
        INSERT INTO cache_entries (rel_path, size_bytes, last_access_unix)
        VALUES (?1, ?2, ?3)
        ON CONFLICT(rel_path) DO UPDATE SET
          size_bytes = excluded.size_bytes,
          last_access_unix = excluded.last_access_unix
        "#,
        rusqlite::params![rel, size, n],
    )
    .map_err(|e| format!("Cannot upsert cache entry: {e}"))?;
    Ok(())
}

/// Mark cache hit: update last access; if row missing (legacy file), upsert from stat.
#[allow(dead_code)] // Reserved for background LRU; not used on thumbnail cache hit hot path.
pub fn touch_resident(conn: &Connection, cache_root: &Path, abs_path: &Path) -> Result<(), String> {
    let meta = fs::metadata(abs_path).map_err(|e| format!("Cannot stat cache file: {e}"))?;
    let rel = rel_path_for_abs(cache_root, abs_path)?;
    let n = now_unix_secs();
    let size = meta.len();
    let n_changed = conn
        .execute(
            "UPDATE cache_entries SET last_access_unix = ?1, size_bytes = ?2 WHERE rel_path = ?3",
            rusqlite::params![n, size, rel],
        )
        .map_err(|e| format!("Cannot touch cache entry: {e}"))?;
    if n_changed == 0 {
        conn.execute(
            "INSERT INTO cache_entries (rel_path, size_bytes, last_access_unix) VALUES (?1, ?2, ?3)",
            rusqlite::params![rel, size, n],
        )
        .map_err(|e| format!("Cannot insert legacy cache entry: {e}"))?;
    }
    Ok(())
}

/// Delete least-recently-used entries until `total_tracked_bytes <= max_bytes`.
/// Production hot path uses [`record_resident_and_evict`]; this remains for tests/tooling.
#[cfg_attr(not(test), allow(dead_code))]
pub fn evict_until_within_cap(conn: &Connection, cache_root: &Path, max_bytes: u64) -> Result<(), String> {
    loop {
        let total = total_tracked_bytes(conn)?;
        if total <= max_bytes {
            return Ok(());
        }
        let rel: Option<String> = conn
            .query_row(
                "SELECT rel_path FROM cache_entries ORDER BY last_access_unix ASC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Cannot select LRU cache entry: {e}"))?;
        let Some(rel) = rel else {
            return Ok(());
        };
        let abs = cache_root.join(&rel);
        let _ = fs::remove_file(&abs);
        conn.execute("DELETE FROM cache_entries WHERE rel_path = ?1", [&rel])
            .map_err(|e| format!("Cannot delete evicted cache row: {e}"))?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::Mutex;

    static MAX_BYTES_ENV_LOCK: Mutex<()> = Mutex::new(());

    struct UnsetEnvVar(&'static str);
    impl Drop for UnsetEnvVar {
        fn drop(&mut self) {
            std::env::remove_var(self.0);
        }
    }

    #[test]
    fn max_cache_bytes_defaults_to_10_gib_when_env_unset() {
        let _guard = MAX_BYTES_ENV_LOCK.lock().unwrap();
        std::env::remove_var("BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES");
        assert_eq!(max_cache_bytes(), DEFAULT_MAX_CACHE_BYTES);
    }

    #[test]
    fn max_cache_bytes_reads_env() {
        let _guard = MAX_BYTES_ENV_LOCK.lock().unwrap();
        std::env::set_var("BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES", "999");
        let _unset = UnsetEnvVar("BETTERBRIDGE_THUMBNAIL_CACHE_MAX_BYTES");
        assert_eq!(max_cache_bytes(), 999);
    }

    #[test]
    fn evict_drops_least_recently_used_first_until_under_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let conn = open_index(root).unwrap();

        let a = root.join("a.jpg");
        let b = root.join("b.jpg");
        fs::File::create(&a).unwrap().write_all(&[0u8; 100]).unwrap();
        fs::File::create(&b).unwrap().write_all(&[0u8; 100]).unwrap();

        conn.execute(
            "INSERT INTO cache_entries (rel_path, size_bytes, last_access_unix) VALUES ('a.jpg', 100, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO cache_entries (rel_path, size_bytes, last_access_unix) VALUES ('b.jpg', 100, 2)",
            [],
        )
        .unwrap();

        evict_until_within_cap(&conn, root, 100).unwrap();
        assert!(!a.exists(), "older entry a.jpg should be evicted first");
        assert!(b.exists());
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM cache_entries", [], |row| row.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn resident_row_exists_false_without_index_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let p = root.join("x.jpg");
        assert!(!resident_row_exists(root, &p).unwrap());
    }

    #[test]
    fn resident_row_exists_true_after_upsert_under_write_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dest = root.join("k.jpg");
        fs::File::create(&dest).unwrap().write_all(&[0u8; 10]).unwrap();

        assert!(!resident_row_exists(root, &dest).unwrap());

        with_write_lock(root, |conn| {
            upsert_resident(conn, root, &dest)?;
            evict_until_within_cap(conn, root, DEFAULT_MAX_CACHE_BYTES)?;
            Ok(())
        })
        .unwrap();

        assert!(resident_row_exists(root, &dest).unwrap());

        let ro = open_index_readonly(root).unwrap();
        let n: i64 = ro
            .query_row(
                "SELECT COUNT(*) FROM cache_entries WHERE rel_path = ?1",
                ["k.jpg"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(n, 1);
    }
}
