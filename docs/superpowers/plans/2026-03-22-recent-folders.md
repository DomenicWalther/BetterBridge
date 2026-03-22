# Recent library folders (MRU) implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist up to 15 library root paths via Tauri Store, show current root + other recents in the sidebar above the folder tree, and allow switching by click with safe validation and error feedback.

**Architecture:** Pure `pushMru` + small display helper in `src/lib/` (Vitest). A dedicated `LibrarySwitcher` (or similar) component owns the sidebar header rows; `App.tsx` loads/saves `recentLibraryRoots` through a thin module using `Store.load('app-settings.json')`. Rust registers `tauri-plugin-store` and capabilities grant `store:default`. Stale roots: `invoke('list_directory', { path })` before committing navigation; on failure, show an inline `role="alert"` message (no new toast library).

**Tech stack:** React 19, Tauri 2, `@tauri-apps/plugin-store`, `tauri-plugin-store`, Vitest, Tailwind (existing), `@tauri-apps/api` `invoke`.

**Spec:** [2026-03-22-recent-folders-design.md](../specs/2026-03-22-recent-folders-design.md)

---

## File map

| File | Role |
|------|------|
| `package.json` | Add `@tauri-apps/plugin-store` dependency |
| `src-tauri/Cargo.toml` | Add `tauri-plugin-store = "2"` |
| `src-tauri/src/lib.rs` | `.plugin(tauri_plugin_store::Builder::default().build())` |
| `src-tauri/capabilities/default.json` | Add `"store:default"` permission |
| `src/lib/mruPaths.ts` | `pushMru`, `recentRootsBelowCurrent` (or inline filter) |
| `src/lib/mruPaths.test.ts` | Unit tests for MRU |
| `src/lib/recentLibraryRootsStore.ts` | Constants: `STORE_FILE`, `STORE_KEY`; `loadRecentRoots()`, `saveRecentRoots(paths)` wrapping `Store` |
| `src/components/LibrarySwitcher.tsx` | Current row + recent rows + divider; optional error banner |
| `src/App.tsx` | State: `recentRoots: string[]`; effects: load on mount; `applyLibraryRoot` for dialog + recent click; render `LibrarySwitcher` above `FolderTree` |

---

### Task 1: MRU pure logic (TDD)

**Files:**
- Create: `src/lib/mruPaths.ts`
- Create: `src/lib/mruPaths.test.ts`

- [ ] **Step 1: Write failing tests**

```typescript
// src/lib/mruPaths.test.ts
import { describe, expect, it } from "vitest";
import { pushMru, recentRootsBelowCurrent } from "./mruPaths";

describe("pushMru", () => {
  it("moves next to front and dedupes", () => {
    expect(pushMru(["/b", "/a"], "/a", 15)).toEqual(["/a", "/b"]);
  });

  it("truncates to max", () => {
    const input = Array.from({ length: 15 }, (_, i) => `/p${i}`);
    const next = "/new";
    const out = pushMru(input, next, 15);
    expect(out).toHaveLength(15);
    expect(out[0]).toBe("/new");
  });
});

describe("recentRootsBelowCurrent", () => {
  it("excludes current from ordered list", () => {
    expect(recentRootsBelowCurrent(["/a", "/b", "/c"], "/b")).toEqual(["/a", "/c"]);
  });

  it("returns full list when current is null", () => {
    expect(recentRootsBelowCurrent(["/a"], null)).toEqual(["/a"]);
  });
});
```

- [ ] **Step 2: Run tests (expect FAIL)**

Run: `cd /home/denen/Programming/betterbridge && npm run test -- src/lib/mruPaths.test.ts`  
Expected: FAIL (imports missing)

- [ ] **Step 3: Implement**

```typescript
// src/lib/mruPaths.ts
const MAX_DEFAULT = 15;

export function pushMru(
  paths: string[],
  next: string,
  max: number = MAX_DEFAULT,
): string[] {
  const without = paths.filter((p) => p !== next);
  return [next, ...without].slice(0, max);
}

/** Paths to show under the active row: stored MRU minus `current` (if set). */
export function recentRootsBelowCurrent(
  stored: string[],
  current: string | null,
): string[] {
  if (current === null) return stored;
  return stored.filter((p) => p !== current);
}
```

- [ ] **Step 4: Run tests (expect PASS)**

Run: `npm run test -- src/lib/mruPaths.test.ts`

- [ ] **Step 5: Commit**

```bash
git add src/lib/mruPaths.ts src/lib/mruPaths.test.ts
git commit -m "feat: add MRU path helpers with tests"
```

---

### Task 2: Tauri Store plugin (Rust + capabilities + npm)

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/capabilities/default.json`
- Modify: `package.json`

- [ ] **Step 1: Add dependencies**

In `src-tauri/Cargo.toml` under `[dependencies]`:

```toml
tauri-plugin-store = "2"
```

Run: `cd /home/denen/Programming/betterbridge && npm install @tauri-apps/plugin-store@^2`

- [ ] **Step 2: Register plugin**

In `src-tauri/src/lib.rs`, after `tauri_plugin_opener` (or dialog), add:

```rust
.plugin(tauri_plugin_store::Builder::default().build())
```

Add at top if needed:

```rust
// tauri_plugin_store is used only via Builder — no extra use required beyond the crate
```

- [ ] **Step 3: Capability**

In `src-tauri/capabilities/default.json`, add to `permissions` array (order with other plugin defaults):

```json
"store:default"
```

- [ ] **Step 4: Verify Rust builds**

Run: `cd /home/denen/Programming/betterbridge/src-tauri && cargo check`  
Expected: success

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json bun.lock src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/lib.rs src-tauri/capabilities/default.json
git commit -m "chore: add tauri-plugin-store and JS bindings"
```

(Include `bun.lock` or `package-lock.json` whichever the repo tracks.)

---

### Task 3: Store read/write module

**Files:**
- Create: `src/lib/recentLibraryRootsStore.ts`

- [ ] **Step 1: Implement (no unit test with real Store — integration is manual)**

```typescript
import { Store } from "@tauri-apps/plugin-store";

export const APP_SETTINGS_FILE = "app-settings.json";
export const RECENT_LIBRARY_ROOTS_KEY = "recentLibraryRoots" as const;

let storePromise: Promise<Store> | null = null;

function getStore(): Promise<Store> {
  if (!storePromise) storePromise = Store.load(APP_SETTINGS_FILE);
  return storePromise;
}

export async function loadRecentRoots(): Promise<string[]> {
  try {
    const store = await getStore();
    const val = await store.get<string[]>(RECENT_LIBRARY_ROOTS_KEY);
    return Array.isArray(val) ? val.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export async function saveRecentRoots(paths: string[]): Promise<void> {
  const store = await getStore();
  await store.set(RECENT_LIBRARY_ROOTS_KEY, paths);
}
```

- [ ] **Step 2: Commit**

```bash
git add src/lib/recentLibraryRootsStore.ts
git commit -m "feat: load/save recent library roots via Tauri Store"
```

---

### Task 4: `LibrarySwitcher` UI

**Files:**
- Create: `src/components/LibrarySwitcher.tsx`

- [ ] **Step 1: Implement component**

Props (suggested):

- `currentRoot: string | null`
- `recentBelow: string[]` — already filtered (from `recentRootsBelowCurrent`)
- `onSelectRecent: (path: string) => void`
- `errorMessage: string | null`
- `onDismissError?: () => void` — optional; or auto-clear after timeout from parent

Use the same row styling vocabulary as `FolderTree` (`src/components/FolderTree.tsx` row classes) for consistency: reuse `rowBase` / selected pattern or extract shared class strings if minimal.

Structure:

1. Optional `role="alert"` strip when `errorMessage` set (text-xs, border-red, padding, dark mode)
2. If `currentRoot`: one row, **selected** style, `truncate`, `title={currentRoot}`, show **basename** as primary label if you add `pathBasename` from existing `src/lib/pathBasename.ts` (optional)
3. `recentBelow.map`: clickable rows, not selected
4. Horizontal rule or `border-b` before children slot is **not** inside this component — parent wraps `FolderTree` below

- [ ] **Step 2: Commit**

```bash
git add src/components/LibrarySwitcher.tsx
git commit -m "feat: add LibrarySwitcher sidebar block"
```

---

### Task 5: Wire `App.tsx` — load, save, validate, layout

**Files:**
- Modify: `src/App.tsx`

- [ ] **Step 1: Add state and effects**

- `import { invoke } from "@tauri-apps/api/core"`
- `import { pushMru, recentRootsBelowCurrent } from "./lib/mruPaths"`
- `import { loadRecentRoots, saveRecentRoots } from "./lib/recentLibraryRootsStore"`
- State: `recentRoots: string[]` (initial `[]`)
- `useEffect` on mount: `loadRecentRoots().then(setRecentRoots)` (catch → `[]`)

- [ ] **Step 2: Centralize `applyLibraryRoot(path: string, options?: { skipListDirectory?: boolean })`**

Async function:

1. `await invoke("list_directory", { path })` — if throws, `setLibraryError(message)`, **return** (do not change `rootPath`)
2. `setRootPath(path)`, `setSelectedFolderPath(path)`, `setLibraryError(null)`
3. `const next = pushMru(recentRoots, path, 15)`; `setRecentRoots(next)`; `try { await saveRecentRoots(next) } catch { /* console.warn */ }`

For **dialog pick**: call `applyLibraryRoot(dir)` after user selects (same as today but through helper).

- [ ] **Step 3: `pickFolder`**

Keep dialog; on success call `applyLibraryRoot(dir)`.

- [ ] **Step 4: Sidebar JSX**

Inside the `<aside>`, **above** `<FolderTree>`:

```tsx
<LibrarySwitcher
  currentRoot={rootPath}
  recentBelow={recentRootsBelowCurrent(recentRoots, rootPath)}
  onSelectRecent={(p) => void applyLibraryRoot(p)}
  errorMessage={libraryError}
/>
<div className="border-b border-zinc-300 dark:border-zinc-700" />
<FolderTree ... />
```

Adjust padding: e.g. `px-2` on aside content wrapper so switcher and tree align.

- [ ] **Step 5: Error state**

`useState<string | null>(null)` for `libraryError`. Optionally clear after 5s with `useEffect` when `libraryError` changes (timer id cleanup).

- [ ] **Step 6: Run full test suite**

Run: `npm run test`  
Expected: all pass

- [ ] **Step 7: Manual smoke (`tauri dev`)**

1. Open folder A → appears current + MRU updates  
2. Open folder B → A under recents  
3. Restart app → list persists; click B without dialog  
4. Point to deleted path (temp dir removed) → error shows, active root unchanged  

- [ ] **Step 8: Commit**

```bash
git add src/App.tsx
git commit -m "feat: persist and display recent library folders in sidebar"
```

---

## Plan review loop

After implementation, re-read this plan against the [spec](../specs/2026-03-22-recent-folders-design.md) for any drift.

---

## Execution handoff

**Plan complete and saved to `docs/superpowers/plans/2026-03-22-recent-folders.md`. Two execution options:**

**1. Subagent-Driven (recommended)** — Dispatch a fresh subagent per task, review between tasks, fast iteration.

**2. Inline Execution** — Execute tasks in this session using executing-plans, batch execution with checkpoints.

**Which approach?**
