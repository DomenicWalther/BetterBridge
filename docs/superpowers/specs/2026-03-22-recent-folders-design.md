# Recent library folders (MRU) — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22

## Context

The app currently keeps a single **library root** in React state (`rootPath` in `App.tsx`), chosen via **Open folder…** (`@tauri-apps/plugin-dialog`). There is **no** memory of previously opened roots across sessions. This spec adds a **most-recently-used (MRU) list** of up to **15** absolute paths, **persisted on disk**, with the **active root** shown **first** in the sidebar and **other roots** listed **below**, **clickable** to switch libraries.

## Requirements

| Topic | Decision |
|--------|-----------|
| Max entries | **15** distinct absolute paths (MRU order: newest first in storage) |
| Persistence | **Tauri Store plugin** — `@tauri-apps/plugin-store` + `tauri-plugin-store` (v2); **not** `localStorage` |
| Store file | One file (e.g. `app-settings.json`) in the app’s store location; key e.g. **`recentLibraryRoots`**: `string[]` |
| Sidebar layout | **Block 1:** Row 1 = **current** library root (visually “active”). **Rows 2+** = MRU list **excluding** the current path (no duplicate). **Block 2:** Divider/spacing, then existing **folder tree** for the active root (unchanged semantics) |
| Open / switch | Choosing **Open folder…** or clicking a **recent** row sets that path as **`rootPath`**, **`selectedFolderPath`** = that root, and updates MRU |
| MRU update rule | On successful switch: move that path to **front** of the stored list, **dedupe**, **truncate to 15** |
| Stale / missing path | **Try** to apply the path like a normal open. On failure: show a **short error** (toast or non-blocking message), **do not** remove the path from MRU, **do not** change the active root |
| First launch | No stored list until first successful open; sidebar shows tree only after a root exists (same as today) |

## Architecture

### Persistence (Approach 2)

- **Rust:** Register `tauri_plugin_store::Builder::default().build()` alongside existing dialog/opener plugins in `src-tauri/src/lib.rs`.
- **Frontend:** `Store.load('app-settings.json')` (exact filename fixed in one module). Read `recentLibraryRoots` on startup / when opening the app shell; write after each successful root change.
- **Why Store over localStorage:** Aligns with future **app-wide settings** in the same file; **disk-backed** and **accessible from Rust** later via the same path (`StoreExt` / `app.store(...)`), per [plugin README](https://github.com/tauri-apps/plugins-workspace/blob/v2/plugins/store/README.md).

### UI composition

- Extract **MRU list + current row** into a small component (e.g. `LibrarySwitcher` or `RecentLibraries`) **above** `FolderTree` in the sidebar column in `App.tsx`, or wrap both in a `Sidebar` component if that keeps `App` readable.
- **Header** may continue to show the current path string as today, or be deduplicated later — not required for v1.

### Data flow

1. **Mount:** Load store → read `recentLibraryRoots` → derive **display list**: `[currentRoot, ...others]` where `others` is stored MRU **without** `currentRoot`.
2. **User opens folder (dialog or recent row):** Update React state; on success, call **MRU helper** → `store.set('recentLibraryRoots', updated)` (auto-save is default for the plugin).
3. **Stale click:** Same state update attempt; **catch** failure → surface error only.

### Pure helpers (testable)

- **`pushMru(paths: string[], next: string, max: number): string[]`** — move `next` to front, dedupe, cap at **15**.
- Unit tests (Vitest) for dedupe, cap, and ordering; no Tauri in unit tests (mock store or test helpers only).

## Tauri configuration

- **Dependencies:** `tauri-plugin-store` in `src-tauri/Cargo.toml`; `@tauri-apps/plugin-store` in `package.json`.
- **Capabilities:** Grant the Store plugin’s default permission set for the main window (e.g. **`store:default`** in `src-tauri/capabilities/default.json`), consistent with `dialog:default` / `opener:default`.

## Error handling

- **Store read failure:** Treat as empty MRU; app remains usable; optional console warning.
- **Store write failure:** Log or toast once; active root still updated in memory for that session if state already applied.

## Testing

- **Vitest:** `pushMru` (and any small derived helpers for display list).
- **Manual:** Open several folders, restart app, confirm order and persistence; trigger missing path and confirm error + list unchanged.

## Out of scope (v1)

- Remove / pin / rename entries in MRU UI
- Keyboard shortcuts for recent slots
- Canonicalizing paths across platforms beyond what the OS returns (store strings as returned until a broader normalization exists)

## Success criteria

- After restart, up to **15** recent library roots appear **below** the current row (when applicable), **persisted** via **Tauri Store**.
- Clicking a recent row switches library; **invalid path** shows **error** and **does not** drop the entry.

## Status

Approved in brainstorming (2026-03-22): persistence via **Approach 2** (Tauri Store plugin); **15** max; sidebar **current + recents + tree**; stale paths — **toast, keep in list**.
