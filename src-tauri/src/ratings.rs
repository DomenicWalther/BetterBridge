//! Star ratings stored under `{libraryRoot}/.betterbridge/ratings.sqlite`.

use crossbeam_channel::{after, select, unbounded, Receiver, Sender};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::State;

/// Write-behind queue: ratings and flags share one flush thread and one SQLite file per library.
#[derive(Debug, Clone)]
pub enum DirtyItem {
    Rating {
        root_key: String,
        rel: String,
        stars: u8,
    },
    Flag {
        root_key: String,
        rel: String,
        /// `0` = clear row; `1` = pick; `2` = reject.
        flag: u8,
    },
}

pub type DirtyQueue = crossbeam_channel::Sender<DirtyItem>;

/// DB `flag_map.flag`: `1` = pick, `2` = reject.
pub const FLAG_PICK: u8 = 1;
pub const FLAG_REJECT: u8 = 2;

/// Extension set must match [isImageFilename.ts](../../../src/lib/isImageFilename.ts).
pub fn is_image_filename(name: &str) -> bool {
    let i = match name.rfind('.') {
        Some(i) => i,
        None => return false,
    };
    let ext = name[i + 1..].to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "jpg" | "jpeg"
            | "jfif"
            | "png"
            | "gif"
            | "webp"
            | "bmp"
            | "tiff"
            | "tif"
            | "heic"
            | "heif"
            | "cr2"
            | "cr3"
            | "nef"
            | "nrw"
            | "arw"
            | "dng"
            | "orf"
            | "raw"
            | "rw2"
            | "pef"
    )
}

fn canonical_root(path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path);
    if p.as_os_str().is_empty() {
        return Err("Path is empty".into());
    }
    std::fs::canonicalize(p).map_err(|e| format!("Invalid path: {e}"))
}

fn rel_path_from_root(root: &Path, file: &Path) -> Result<String, String> {
    let rel = file
        .strip_prefix(root)
        .map_err(|_| "File path is not under library root".to_string())?;
    if rel.as_os_str().is_empty() {
        return Err("Invalid path".to_string());
    }
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

fn betterbridge_dir(root: &Path) -> PathBuf {
    root.join(".betterbridge")
}

/// Reads must not litter browsed folders: only writes create the DB (writer
/// thread via `open_or_create_db`); a missing DB simply means "no metadata yet".
fn db_exists(root: &Path) -> bool {
    betterbridge_dir(root).join("ratings.sqlite").exists()
}

fn open_or_create_db(root: &Path) -> Result<Connection, String> {
    let dir = betterbridge_dir(root);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create .betterbridge: {e}"))?;
    let db_path = dir.join("ratings.sqlite");
    let conn = Connection::open(&db_path).map_err(|e| format!("Cannot open ratings DB: {e}"))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| e.to_string())?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|e| e.to_string())?;
    conn.pragma_update(None, "cache_size", "-32000")
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_millis(5000))
        .map_err(|e| e.to_string())?;
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS ratings (
          rel_path TEXT PRIMARY KEY NOT NULL,
          stars INTEGER NOT NULL CHECK (stars >= 1 AND stars <= 5),
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS flag_map (
          rel_path TEXT PRIMARY KEY NOT NULL,
          flag INTEGER NOT NULL CHECK (flag IN (1, 2)),
          updated_at INTEGER NOT NULL
        );
        "#,
    )
    .map_err(|e| format!("Schema init: {e}"))?;
    Ok(conn)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn flush_one_root_batch_ratings(conn: &mut Connection, entries: &[(String, u8)]) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    let mut last: HashMap<String, u8> = HashMap::new();
    for (rel, stars) in entries {
        last.insert(rel.clone(), *stars);
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for (rel, stars) in last {
        if stars == 0 {
            tx.execute("DELETE FROM ratings WHERE rel_path = ?1", [&rel])
                .map_err(|e| e.to_string())?;
        } else {
            let t = now_ms();
            tx.execute(
                "INSERT OR REPLACE INTO ratings (rel_path, stars, updated_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![rel, stars as i64, t],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn flush_one_root_batch_flags(conn: &mut Connection, entries: &[(String, u8)]) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    let mut last: HashMap<String, u8> = HashMap::new();
    for (rel, flag) in entries {
        last.insert(rel.clone(), *flag);
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for (rel, flag) in last {
        if flag == 0 {
            tx.execute("DELETE FROM flag_map WHERE rel_path = ?1", [&rel])
                .map_err(|e| e.to_string())?;
        } else {
            let t = now_ms();
            tx.execute(
                "INSERT OR REPLACE INTO flag_map (rel_path, flag, updated_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![rel, flag as i64, t],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn flush_all_pending(
    buf: &mut Vec<DirtyItem>,
    writers: &mut HashMap<String, Connection>,
) {
    if buf.is_empty() {
        return;
    }
    let mut by_root_ratings: HashMap<String, Vec<(String, u8)>> = HashMap::new();
    let mut by_root_flags: HashMap<String, Vec<(String, u8)>> = HashMap::new();
    for item in buf.drain(..) {
        match item {
            DirtyItem::Rating { root_key, rel, stars } => {
                by_root_ratings
                    .entry(root_key)
                    .or_default()
                    .push((rel, stars));
            }
            DirtyItem::Flag { root_key, rel, flag } => {
                by_root_flags
                    .entry(root_key)
                    .or_default()
                    .push((rel, flag));
            }
        }
    }
    let mut all_roots = std::collections::HashSet::<String>::new();
    all_roots.extend(by_root_ratings.keys().cloned());
    all_roots.extend(by_root_flags.keys().cloned());
    for root_key in all_roots {
        let ratings = by_root_ratings.remove(&root_key).unwrap_or_default();
        let flags = by_root_flags.remove(&root_key).unwrap_or_default();
        let conn = match writers.entry(root_key) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(v) => match open_or_create_db(Path::new(v.key())) {
                Ok(c) => v.insert(c),
                Err(e) => {
                    eprintln!("ratings: open writer DB failed: {e}");
                    continue;
                }
            },
        };
        if !ratings.is_empty() {
            if let Err(e) = flush_one_root_batch_ratings(conn, &ratings) {
                eprintln!("ratings: flush failed: {e}");
            }
        }
        if !flags.is_empty() {
            if let Err(e) = flush_one_root_batch_flags(conn, &flags) {
                eprintln!("ratings: flag flush failed: {e}");
            }
        }
    }
}

fn ratings_flush_loop(
    dirty_rx: Receiver<DirtyItem>,
    shutdown_rx: Receiver<()>,
) {
    let mut buf: Vec<DirtyItem> = Vec::new();
    let mut writers: HashMap<String, Connection> = HashMap::new();

    loop {
        if buf.is_empty() {
            select! {
                recv(shutdown_rx) -> _ => {
                    flush_all_pending(&mut buf, &mut writers);
                    while let Ok(d) = dirty_rx.try_recv() {
                        buf.push(d);
                        if buf.len() >= 50 {
                            flush_all_pending(&mut buf, &mut writers);
                        }
                    }
                    flush_all_pending(&mut buf, &mut writers);
                    return;
                }
                recv(dirty_rx) -> msg => {
                    match msg {
                        Ok(d) => {
                            buf.push(d);
                            if buf.len() >= 50 {
                                flush_all_pending(&mut buf, &mut writers);
                            }
                        }
                        Err(_) => {
                            flush_all_pending(&mut buf, &mut writers);
                            return;
                        }
                    }
                }
            }
        } else if buf.len() >= 50 {
            flush_all_pending(&mut buf, &mut writers);
        } else {
            select! {
                recv(shutdown_rx) -> _ => {
                    flush_all_pending(&mut buf, &mut writers);
                    while let Ok(d) = dirty_rx.try_recv() {
                        buf.push(d);
                        if buf.len() >= 50 {
                            flush_all_pending(&mut buf, &mut writers);
                        }
                    }
                    flush_all_pending(&mut buf, &mut writers);
                    return;
                }
                recv(dirty_rx) -> msg => {
                    match msg {
                        Ok(d) => {
                            buf.push(d);
                            if buf.len() >= 50 {
                                flush_all_pending(&mut buf, &mut writers);
                            }
                        }
                        Err(_) => {
                            flush_all_pending(&mut buf, &mut writers);
                            return;
                        }
                    }
                }
                recv(after(Duration::from_millis(300))) -> _ => {
                    flush_all_pending(&mut buf, &mut writers);
                }
            }
        }
    }
}

pub struct RatingsState {
    inner: Mutex<Option<(String, Connection)>>,
    dirty_tx: DirtyQueue,
    shutdown_tx: Mutex<Option<Sender<()>>>,
    flush_join: Mutex<Option<JoinHandle<()>>>,
}

impl RatingsState {
    pub fn new() -> Self {
        let (dirty_tx, dirty_rx) = unbounded::<DirtyItem>();
        let (shutdown_tx, shutdown_rx) = crossbeam_channel::bounded(1);
        let handle = std::thread::spawn(move || ratings_flush_loop(dirty_rx, shutdown_rx));
        Self {
            inner: Mutex::new(None),
            dirty_tx,
            shutdown_tx: Mutex::new(Some(shutdown_tx)),
            flush_join: Mutex::new(Some(handle)),
        }
    }

    /// Stops the flush thread after draining the queue (called on app exit and from `Drop`).
    pub fn shutdown_flush(&self) {
        let tx = self
            .shutdown_tx
            .lock()
            .ok()
            .and_then(|mut g| g.take());
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
        if let Ok(mut g) = self.flush_join.lock() {
            if let Some(h) = g.take() {
                let _ = h.join();
            }
        }
    }
}

impl Default for RatingsState {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for RatingsState {
    fn drop(&mut self) {
        self.shutdown_flush();
    }
}

impl RatingsState {
    /// Uses an already-canonical root path (avoids a second `canonicalize` per invoke).
    fn with_conn_at_root<T>(
        &self,
        root_canon: &Path,
        f: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let root_key = root_canon.to_string_lossy().to_string();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Ratings lock poisoned".to_string())?;
        let need_new = match guard.as_ref() {
            Some((cached, _)) => cached != &root_key,
            None => true,
        };
        if need_new {
            *guard = Some((root_key, open_or_create_db(root_canon)?));
        }
        let (_, conn) = guard
            .as_mut()
            .ok_or_else(|| "Ratings connection missing".to_string())?;
        f(conn)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RatingRow {
    pub path: String,
    pub stars: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetRatingsArgs {
    pub root_path: String,
    pub paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetRatingArgs {
    pub root_path: String,
    pub path: String,
    pub stars: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagRow {
    pub path: String,
    /// `1` = pick, `2` = reject (matches `FLAG_PICK` / `FLAG_REJECT`).
    pub flag: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFlagsArgs {
    pub root_path: String,
    pub paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetFlagArgs {
    pub root_path: String,
    pub path: String,
    /// `0` = unflagged (delete row); `1` = pick; `2` = reject.
    pub flag: u8,
}

pub fn get_ratings_inner(state: &RatingsState, args: GetRatingsArgs) -> Result<Vec<RatingRow>, String> {
    if args.paths.is_empty() {
        return Ok(vec![]);
    }
    let root_canon = canonical_root(&args.root_path)?;
    if !db_exists(&root_canon) {
        return Ok(vec![]);
    }
    let mut rel_paths: Vec<String> = Vec::new();
    // Map rel_path → original path from the request (matches `list_directory` paths; not canonical).
    let mut rel_to_display: std::collections::HashMap<String, String> = std::collections::HashMap::new();

    for p in &args.paths {
        let file = canonical_root(p)?;
        if !file.starts_with(&root_canon) {
            return Err("File path is not under library root".to_string());
        }
        let name = file
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "Invalid file name".to_string())?;
        if !is_image_filename(name) {
            return Err(format!("Not an image file: {name}"));
        }
        let rel = rel_path_from_root(&root_canon, &file)?;
        rel_to_display.insert(rel.clone(), p.clone());
        rel_paths.push(rel);
    }

    rel_paths.sort();
    rel_paths.dedup();

    state.with_conn_at_root(&root_canon, |conn| {
        if rel_paths.is_empty() {
            return Ok(vec![]);
        }
        let placeholders = (0..rel_paths.len())
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("SELECT rel_path, stars FROM ratings WHERE rel_path IN ({placeholders})");
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(rusqlite::params_from_iter(rel_paths.iter()))
            .map_err(|e| e.to_string())?;

        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let rel: String = row.get(0).map_err(|e| e.to_string())?;
            let stars_i: i64 = row.get(1).map_err(|e| e.to_string())?;
            let stars = u8::try_from(stars_i).map_err(|_| "Invalid stars in DB".to_string())?;
            let path = rel_to_display
                .get(&rel)
                .cloned()
                .unwrap_or_else(|| root_canon.join(&rel).to_string_lossy().to_string());
            out.push(RatingRow { path, stars });
        }
        Ok(out)
    })
}

pub fn get_flags_inner(state: &RatingsState, args: GetFlagsArgs) -> Result<Vec<FlagRow>, String> {
    if args.paths.is_empty() {
        return Ok(vec![]);
    }
    let root_canon = canonical_root(&args.root_path)?;
    if !db_exists(&root_canon) {
        return Ok(vec![]);
    }
    let mut rel_paths: Vec<String> = Vec::new();
    let mut rel_to_display: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();

    for p in &args.paths {
        let file = canonical_root(p)?;
        if !file.starts_with(&root_canon) {
            return Err("File path is not under library root".to_string());
        }
        let name = file
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "Invalid file name".to_string())?;
        if !is_image_filename(name) {
            return Err(format!("Not an image file: {name}"));
        }
        let rel = rel_path_from_root(&root_canon, &file)?;
        rel_to_display.insert(rel.clone(), p.clone());
        rel_paths.push(rel);
    }

    rel_paths.sort();
    rel_paths.dedup();

    state.with_conn_at_root(&root_canon, |conn| {
        if rel_paths.is_empty() {
            return Ok(vec![]);
        }
        let placeholders = (0..rel_paths.len())
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("SELECT rel_path, flag FROM flag_map WHERE rel_path IN ({placeholders})");
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(rusqlite::params_from_iter(rel_paths.iter()))
            .map_err(|e| e.to_string())?;

        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let rel: String = row.get(0).map_err(|e| e.to_string())?;
            let flag_i: i64 = row.get(1).map_err(|e| e.to_string())?;
            let flag = u8::try_from(flag_i).map_err(|_| "Invalid flag in DB".to_string())?;
            let path = rel_to_display
                .get(&rel)
                .cloned()
                .unwrap_or_else(|| root_canon.join(&rel).to_string_lossy().to_string());
            out.push(FlagRow { path, flag });
        }
        Ok(out)
    })
}

pub fn set_flag_inner(state: &RatingsState, args: SetFlagArgs) -> Result<(), String> {
    if args.flag > 2 {
        return Err("flag must be 0..=2".to_string());
    }
    let root_canon = canonical_root(&args.root_path)?;
    let file = canonical_root(&args.path)?;
    if !file.starts_with(&root_canon) {
        return Err("File path is not under library root".to_string());
    }
    let name = file
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid file name".to_string())?;
    if !is_image_filename(name) {
        return Err(format!("Not an image file: {name}"));
    }
    let rel = rel_path_from_root(&root_canon, &file)?;
    let root_key = root_canon.to_string_lossy().to_string();
    state
        .dirty_tx
        .try_send(DirtyItem::Flag {
            root_key,
            rel,
            flag: args.flag,
        })
        .map_err(|_| "ratings queue disconnected".to_string())?;
    Ok(())
}

pub fn set_rating_inner(state: &RatingsState, args: SetRatingArgs) -> Result<(), String> {
    if args.stars > 5 {
        return Err("stars must be 0..=5".to_string());
    }
    let root_canon = canonical_root(&args.root_path)?;
    let file = canonical_root(&args.path)?;
    if !file.starts_with(&root_canon) {
        return Err("File path is not under library root".to_string());
    }
    let name = file
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid file name".to_string())?;
    if !is_image_filename(name) {
        return Err(format!("Not an image file: {name}"));
    }
    let rel = rel_path_from_root(&root_canon, &file)?;
    let root_key = root_canon.to_string_lossy().to_string();
    state
        .dirty_tx
        .try_send(DirtyItem::Rating {
            root_key,
            rel,
            stars: args.stars,
        })
        .map_err(|_| "ratings queue disconnected".to_string())?;
    Ok(())
}

#[tauri::command]
pub fn get_ratings(state: State<'_, RatingsState>, args: GetRatingsArgs) -> Result<Vec<RatingRow>, String> {
    get_ratings_inner(&state, args)
}

#[tauri::command]
pub fn set_rating(state: State<'_, RatingsState>, args: SetRatingArgs) -> Result<(), String> {
    set_rating_inner(&state, args)
}

#[tauri::command]
pub fn get_flags(state: State<'_, RatingsState>, args: GetFlagsArgs) -> Result<Vec<FlagRow>, String> {
    get_flags_inner(&state, args)
}

#[tauri::command]
pub fn set_flag(state: State<'_, RatingsState>, args: SetFlagArgs) -> Result<(), String> {
    set_flag_inner(&state, args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;
    use tempfile::tempdir;

    fn wait_for_flush() {
        std::thread::sleep(Duration::from_millis(400));
    }

    #[test]
    fn rel_path_nested() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("photo");
        fs::create_dir(&photo).unwrap();
        let jpg = photo.join("a.jpg");
        fs::File::create(&jpg).unwrap();
        let root = dir.path();
        let rel = rel_path_from_root(root, &jpg).unwrap();
        assert_eq!(rel, "photo/a.jpg");
    }

    #[test]
    fn outside_root_rejected() {
        let dir = tempdir().unwrap();
        let other = tempdir().unwrap();
        let f = other.path().join("x.jpg");
        fs::File::create(&f).unwrap();
        assert!(rel_path_from_root(dir.path(), &f).is_err());
    }

    #[test]
    fn image_ext() {
        assert!(!is_image_filename("x.txt"));
        assert!(is_image_filename("x.JPG"));
    }

    #[test]
    fn round_trip() {
        let state = RatingsState::default();
        let dir = tempdir().unwrap();
        let jpg = dir.path().join("a.jpg");
        fs::File::create(&jpg).unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let path = jpg.to_string_lossy().to_string();
        set_rating_inner(
            &state,
            SetRatingArgs {
                root_path: root.clone(),
                path: path.clone(),
                stars: 3,
            },
        )
        .unwrap();
        wait_for_flush();
        let rows = get_ratings_inner(
            &state,
            GetRatingsArgs {
                root_path: root,
                paths: vec![path],
            },
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].stars, 3);
    }

    #[test]
    fn set_zero_clears() {
        let state = RatingsState::default();
        let dir = tempdir().unwrap();
        let jpg = dir.path().join("a.jpg");
        fs::File::create(&jpg).unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let path = jpg.to_string_lossy().to_string();
        set_rating_inner(
            &state,
            SetRatingArgs {
                root_path: root.clone(),
                path: path.clone(),
                stars: 4,
            },
        )
        .unwrap();
        set_rating_inner(
            &state,
            SetRatingArgs {
                root_path: root.clone(),
                path: path.clone(),
                stars: 0,
            },
        )
        .unwrap();
        wait_for_flush();
        let rows = get_ratings_inner(
            &state,
            GetRatingsArgs {
                root_path: root,
                paths: vec![path],
            },
        )
        .unwrap();
        assert!(rows.is_empty());
    }

    #[test]
    fn get_ratings_path_matches_request_not_only_canonical() {
        let state = RatingsState::default();
        let dir = tempdir().unwrap();
        let jpg = dir.path().join("a.jpg");
        fs::File::create(&jpg).unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let requested = jpg.to_string_lossy().to_string();
        set_rating_inner(
            &state,
            SetRatingArgs {
                root_path: root.clone(),
                path: requested.clone(),
                stars: 4,
            },
        )
        .unwrap();
        wait_for_flush();
        let rows = get_ratings_inner(
            &state,
            GetRatingsArgs {
                root_path: root,
                paths: vec![requested.clone()],
            },
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].path, requested);
        assert_eq!(rows[0].stars, 4);
    }

    #[test]
    fn switch_root_uses_second_db() {
        let state = RatingsState::default();
        let dir1 = tempdir().unwrap();
        let dir2 = tempdir().unwrap();
        let a1 = dir1.path().join("a.jpg");
        let a2 = dir2.path().join("b.jpg");
        fs::File::create(&a1).unwrap();
        fs::File::create(&a2).unwrap();
        let r1 = dir1.path().to_string_lossy().to_string();
        let r2 = dir2.path().to_string_lossy().to_string();
        set_rating_inner(
            &state,
            SetRatingArgs {
                root_path: r1.clone(),
                path: a1.to_string_lossy().to_string(),
                stars: 2,
            },
        )
        .unwrap();
        set_rating_inner(
            &state,
            SetRatingArgs {
                root_path: r2.clone(),
                path: a2.to_string_lossy().to_string(),
                stars: 5,
            },
        )
        .unwrap();
        wait_for_flush();
        let rows1 = get_ratings_inner(
            &state,
            GetRatingsArgs {
                root_path: r1,
                paths: vec![a1.to_string_lossy().to_string()],
            },
        )
        .unwrap();
        let rows2 = get_ratings_inner(
            &state,
            GetRatingsArgs {
                root_path: r2,
                paths: vec![a2.to_string_lossy().to_string()],
            },
        )
        .unwrap();
        assert_eq!(rows1[0].stars, 2);
        assert_eq!(rows2[0].stars, 5);
    }

    #[test]
    fn flag_round_trip() {
        let state = RatingsState::default();
        let dir = tempdir().unwrap();
        let jpg = dir.path().join("a.jpg");
        fs::File::create(&jpg).unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let path = jpg.to_string_lossy().to_string();
        set_flag_inner(
            &state,
            SetFlagArgs {
                root_path: root.clone(),
                path: path.clone(),
                flag: FLAG_PICK,
            },
        )
        .unwrap();
        wait_for_flush();
        let rows = get_flags_inner(
            &state,
            GetFlagsArgs {
                root_path: root,
                paths: vec![path],
            },
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].flag, FLAG_PICK);
    }

    #[test]
    fn set_flag_zero_clears() {
        let state = RatingsState::default();
        let dir = tempdir().unwrap();
        let jpg = dir.path().join("a.jpg");
        fs::File::create(&jpg).unwrap();
        let root = dir.path().to_string_lossy().to_string();
        let path = jpg.to_string_lossy().to_string();
        set_flag_inner(
            &state,
            SetFlagArgs {
                root_path: root.clone(),
                path: path.clone(),
                flag: FLAG_REJECT,
            },
        )
        .unwrap();
        set_flag_inner(
            &state,
            SetFlagArgs {
                root_path: root.clone(),
                path: path.clone(),
                flag: 0,
            },
        )
        .unwrap();
        wait_for_flush();
        let rows = get_flags_inner(
            &state,
            GetFlagsArgs {
                root_path: root,
                paths: vec![path],
            },
        )
        .unwrap();
        assert!(rows.is_empty());
    }
}
