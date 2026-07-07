mod thumbnail;
mod thumbnail_cache_index;
mod ratings;

use chrono::{NaiveDate, NaiveTime, TimeZone, Utc};
use exif::{DateTime as ExifDateTime, In, Reader as ExifReader, Tag, Value};
use ratings::{get_flags, get_ratings, is_image_filename, set_flag, set_rating, RatingsState};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::Manager;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    /// Unix seconds; files only. `None` for directories or if `metadata` fails.
    pub modified_unix_secs: Option<u64>,
}

fn normalize_user_path(path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path);
    if p.as_os_str().is_empty() {
        return Err("Path is empty".into());
    }
    fs::canonicalize(p).map_err(|e| format!("Invalid path: {e}"))
}

/// Lists files and subdirectories in `path`. Directories are listed first, then files; names are sorted case-insensitively.
#[tauri::command]
fn list_directory(path: String) -> Result<Vec<FsEntry>, String> {
    let dir = normalize_user_path(&path)?;
    let read = fs::read_dir(&dir).map_err(|e| format!("Cannot read directory: {e}"))?;

    let mut entries: Vec<FsEntry> = read
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            let ft = e.file_type().ok()?;
            let is_directory = ft.is_dir();
            let path = e.path();
            let path_str = path.to_string_lossy().into_owned();
            let modified_unix_secs = if is_directory {
                None
            } else {
                fs::metadata(&path).ok().and_then(|m| m.modified().ok()).map(|t| {
                    t.duration_since(UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0)
                })
            };
            Some(FsEntry {
                name,
                path: path_str,
                is_directory,
                modified_unix_secs,
            })
        })
        .collect();

    entries.sort_by(|a, b| match (a.is_directory, b.is_directory) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    Ok(entries)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemRoot {
    pub name: String,
    pub path: String,
    /// "user" for quick-access folders, "drive" for volume roots.
    pub kind: String,
}

/// Top-level entry points for the filesystem explorer: quick-access user
/// folders followed by mounted drives.
#[tauri::command]
fn list_system_roots() -> Vec<SystemRoot> {
    let mut roots = Vec::new();

    let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    if let Some(home) = std::env::var_os(home_var) {
        let home = PathBuf::from(home);
        let quick: [(&str, Option<&str>); 5] = [
            ("Home", None),
            ("Desktop", Some("Desktop")),
            ("Documents", Some("Documents")),
            ("Downloads", Some("Downloads")),
            ("Pictures", Some("Pictures")),
        ];
        for (label, sub) in quick {
            let p = match sub {
                Some(s) => home.join(s),
                None => home.clone(),
            };
            if p.is_dir() {
                roots.push(SystemRoot {
                    name: label.to_string(),
                    path: p.to_string_lossy().into_owned(),
                    kind: "user".into(),
                });
            }
        }
    }

    #[cfg(windows)]
    for letter in b'A'..=b'Z' {
        let path = format!("{}:\\", letter as char);
        if fs::metadata(&path).is_ok() {
            roots.push(SystemRoot {
                name: format!("{}:", letter as char),
                path,
                kind: "drive".into(),
            });
        }
    }

    #[cfg(not(windows))]
    roots.push(SystemRoot {
        name: "/".into(),
        path: "/".into(),
        kind: "drive".into(),
    });

    roots
}

/// Returns the cache path of the thumbnail JPEG. The webview loads it via the asset
/// protocol — off the JS main thread, unlike parsing base64 data URLs out of JSON IPC.
#[tauri::command]
async fn ensure_thumbnail(path: String) -> Result<String, String> {
    let (tx, rx) = oneshot::channel();
    rayon::spawn(move || {
        let result = thumbnail::ensure_thumbnail_sync(&path);
        let _ = tx.send(result);
    });
    rx.await.map_err(|_| "channel closed".to_string())?
}

/// Bounded ~1920px preview JPEG for the main viewer. Always returns the cache path —
/// the webview loads it via the asset protocol instead of parsing multi-MB base64 JSON.
#[tauri::command]
async fn ensure_preview(path: String) -> Result<String, String> {
    let (tx, rx) = oneshot::channel();
    rayon::spawn(move || {
        let result = thumbnail::ensure_preview_sync(&path);
        let _ = tx.send(result);
    });
    rx.await.map_err(|_| "channel closed".to_string())?
}

/// Temporary: thumbnail pipeline diagnostics for a single file (SOI scan, embed decode, cache hit).
#[tauri::command]
async fn debug_single_file(path: String) -> Result<thumbnail::ThumbnailDebugInfo, String> {
    tokio::task::spawn_blocking(move || thumbnail::debug_single_file_sync(&path))
        .await
        .map_err(|e| format!("Debug task failed: {e}"))?
}

fn exif_datetime_to_unix(dt: &ExifDateTime) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(dt.year as i32, dt.month as u32, dt.day as u32)?;
    let t = NaiveTime::from_hms_opt(dt.hour as u32, dt.minute as u32, dt.second as u32)?;
    let naive = date.and_time(t);
    Some(Utc.from_utc_datetime(&naive).timestamp())
}

fn read_capture_unix(path: &str) -> Option<i64> {
    let file = std::fs::File::open(path).ok()?;
    let mut buf = std::io::BufReader::new(file);
    let reader = ExifReader::new();
    let exif = reader.read_from_container(&mut buf).ok()?;
    let field = exif.get_field(Tag::DateTimeOriginal, In::PRIMARY)?;
    match &field.value {
        Value::Ascii(v) if !v.is_empty() => {
            let dt = ExifDateTime::from_ascii(&v[0]).ok()?;
            exif_datetime_to_unix(&dt)
        }
        _ => None,
    }
}

fn capture_dates_sync(paths: Vec<String>) -> HashMap<String, i64> {
    paths
        .into_par_iter()
        .filter_map(|p| {
            let name = Path::new(&p).file_name()?.to_str()?;
            if !is_image_filename(name) {
                return None;
            }
            if !Path::new(&p).is_file() {
                return None;
            }
            read_capture_unix(&p).map(|ts| (p, ts))
        })
        .collect()
}

/// Reads EXIF `DateTimeOriginal` only; returns paths that had a parseable tag.
#[tauri::command]
async fn get_capture_dates(paths: Vec<String>) -> Result<HashMap<String, i64>, String> {
    tokio::task::spawn_blocking(move || capture_dates_sync(paths))
        .await
        .map_err(|e| format!("Task join failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn list_directory_sorts_directories_before_files_then_case_insensitive() {
        let dir = tempdir().unwrap();
        let p = dir.path();
        fs::File::create(p.join("B.txt")).unwrap();
        fs::File::create(p.join("a.txt")).unwrap();
        fs::create_dir(p.join("Z")).unwrap();
        fs::create_dir(p.join("m")).unwrap();
        let path = p.to_string_lossy().to_string();
        let entries = list_directory(path).unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].name, "m");
        assert!(entries[0].is_directory);
        assert!(entries[0].modified_unix_secs.is_none());
        assert_eq!(entries[1].name, "Z");
        assert!(entries[1].is_directory);
        assert!(entries[1].modified_unix_secs.is_none());
        assert_eq!(entries[2].name, "a.txt");
        assert!(!entries[2].is_directory);
        assert!(entries[2].modified_unix_secs.is_some());
        assert_eq!(entries[3].name, "B.txt");
        assert!(!entries[3].is_directory);
        assert!(entries[3].modified_unix_secs.is_some());
    }

    #[test]
    fn list_directory_skips_dot_prefixed_names() {
        let dir = tempdir().unwrap();
        fs::File::create(dir.path().join(".hidden")).unwrap();
        fs::File::create(dir.path().join("visible.txt")).unwrap();
        let path = dir.path().to_string_lossy().to_string();
        let entries = list_directory(path).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "visible.txt");
    }

    #[test]
    fn list_directory_rejects_empty_path() {
        let err = list_directory(String::new()).unwrap_err();
        assert!(err.contains("empty") || err.contains("Empty"));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .manage(RatingsState::default())
        .invoke_handler(tauri::generate_handler![
            list_directory,
            list_system_roots,
            ensure_thumbnail,
            ensure_preview,
            debug_single_file,
            get_ratings,
            set_rating,
            get_flags,
            set_flag,
            get_capture_dates
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<RatingsState>().shutdown_flush();
            }
        });
}
