mod thumbnail;
mod thumbnail_cache_index;
mod ratings;

use ratings::{get_ratings, set_rating, RatingsState};
use tauri::Manager;

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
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
            Some(FsEntry {
                name,
                path: path_str,
                is_directory,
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

/// Returns the absolute path to a JPEG thumbnail under `~/.betterbridge/thumbnails/`.
#[tauri::command]
async fn ensure_thumbnail(path: String) -> Result<String, String> {
    let (tx, rx) = oneshot::channel();
    rayon::spawn(move || {
        let result = thumbnail::ensure_thumbnail_sync(&path);
        let _ = tx.send(result);
    });
    rx.await.map_err(|_| "Thumbnail task channel closed".to_string())?
}

/// Bounded ~1920px preview JPEG for the main viewer (avoids decoding full originals in the webview).
#[tauri::command]
async fn ensure_preview(path: String) -> Result<String, String> {
    let (tx, rx) = oneshot::channel();
    rayon::spawn(move || {
        let result = thumbnail::ensure_preview_sync(&path);
        let _ = tx.send(result);
    });
    rx.await.map_err(|_| "Preview task channel closed".to_string())?
}

/// Temporary: thumbnail pipeline diagnostics for a single file (SOI scan, embed decode, cache hit).
#[tauri::command]
async fn debug_single_file(path: String) -> Result<thumbnail::ThumbnailDebugInfo, String> {
    tokio::task::spawn_blocking(move || thumbnail::debug_single_file_sync(&path))
        .await
        .map_err(|e| format!("Debug task failed: {e}"))?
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
        assert_eq!(entries[1].name, "Z");
        assert!(entries[1].is_directory);
        assert_eq!(entries[2].name, "a.txt");
        assert!(!entries[2].is_directory);
        assert_eq!(entries[3].name, "B.txt");
        assert!(!entries[3].is_directory);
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
            ensure_thumbnail,
            ensure_preview,
            debug_single_file,
            get_ratings,
            set_rating
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<RatingsState>().shutdown_flush();
            }
        });
}
