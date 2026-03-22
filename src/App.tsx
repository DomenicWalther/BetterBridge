import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderTree } from "./components/FolderTree";
import { FileList } from "./components/FileList";
import { MediaWorkStatusBar } from "./components/MediaWorkStatusBar";
import { LibrarySwitcher } from "./components/LibrarySwitcher";
import { pushMru, recentRootsBelowCurrent } from "./lib/mruPaths";
import {
  loadRecentRoots,
  saveRecentRoots,
} from "./lib/recentLibraryRootsStore";

function App() {
  const [rootPath, setRootPath] = useState<string | null>(null);
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(
    null,
  );
  const [recentRoots, setRecentRoots] = useState<string[]>([]);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  useEffect(() => {
    void loadRecentRoots()
      .then(setRecentRoots)
      .catch(() => setRecentRoots([]));
  }, []);

  useEffect(() => {
    if (!libraryError) return;
    const t = window.setTimeout(() => setLibraryError(null), 5000);
    return () => window.clearTimeout(t);
  }, [libraryError]);

  const applyLibraryRoot = useCallback(async (path: string) => {
    try {
      await invoke("list_directory", { path });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setLibraryError(msg);
      return;
    }
    setRootPath(path);
    setSelectedFolderPath(path);
    setLibraryError(null);
    setRecentRoots((prev) => {
      const next = pushMru(prev, path, 15);
      void saveRecentRoots(next).catch(() => {
        /* disk write failed; in-memory state still updated */
      });
      return next;
    });
  }, []);

  const pickFolder = useCallback(async () => {
    const dir = await open({
      directory: true,
      multiple: false,
      title: "Open folder",
    });
    if (dir === null || Array.isArray(dir)) return;
    await applyLibraryRoot(dir);
  }, [applyLibraryRoot]);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-zinc-200 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="flex shrink-0 items-center gap-3 border-b border-zinc-300 bg-zinc-100 px-3.5 py-2.5 dark:border-zinc-700 dark:bg-zinc-900">
        <h1 className="m-0 text-lg font-semibold tracking-tight">BetterBridge</h1>
        <button
          type="button"
          className="rounded-lg border border-zinc-400 bg-white px-3 py-1.5 text-[0.95rem] font-medium text-zinc-950 hover:border-blue-600 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:border-blue-400 dark:hover:bg-zinc-700"
          onClick={pickFolder}
        >
          Open folder…
        </button>
        {rootPath && (
          <span
            className="min-w-0 flex-1 truncate text-xs text-zinc-600 dark:text-zinc-400"
            title={rootPath}
          >
            {rootPath}
          </span>
        )}
      </header>
      <div className="flex min-h-0 flex-1">
        <aside
          id="folder-tree-panel"
          className={`shrink-0 border-zinc-300 bg-zinc-100 transition-[width] duration-200 ease-out dark:border-zinc-700 dark:bg-zinc-900 ${
            sidebarCollapsed
              ? "w-0 min-w-0 overflow-hidden border-r-0 p-0"
              : "w-[280px] min-w-[200px] overflow-y-auto overflow-x-hidden border-r py-2"
          }`}
          aria-label="Folder tree"
          aria-hidden={sidebarCollapsed}
        >
          <LibrarySwitcher
            currentRoot={rootPath}
            recentBelow={recentRootsBelowCurrent(recentRoots, rootPath)}
            onSelectRecent={(p) => void applyLibraryRoot(p)}
            errorMessage={libraryError}
          />
          <div
            className="shrink-0 border-b border-zinc-300 dark:border-zinc-700"
            aria-hidden
          />
          <FolderTree
            rootPath={rootPath}
            selectedFolderPath={selectedFolderPath}
            onSelectFolder={setSelectedFolderPath}
          />
        </aside>
        <button
          type="button"
          className="flex w-7 shrink-0 items-stretch justify-center border-r border-zinc-300 bg-zinc-100 px-0 py-0 text-sm text-zinc-600 hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
          onClick={() => setSidebarCollapsed((c) => !c)}
          aria-expanded={!sidebarCollapsed}
          aria-controls="folder-tree-panel"
          title={sidebarCollapsed ? "Show folders" : "Hide folders"}
        >
          <span className="flex flex-1 items-center justify-center">
            {sidebarCollapsed ? "▶" : "◀"}
          </span>
        </button>
        <main
          id="file-browser-main"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-zinc-50 p-3 px-4 dark:bg-zinc-950"
        >
          <FileList
            folderPath={selectedFolderPath}
            libraryRoot={rootPath}
          />
        </main>
      </div>
      <MediaWorkStatusBar />
    </div>
  );
}

export default App;
