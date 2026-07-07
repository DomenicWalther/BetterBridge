import { useCallback, useEffect, useState } from "react";
import { SystemExplorer } from "./components/SystemExplorer";
import { FileList } from "./components/FileList";
import { MediaWorkStatusBar } from "./components/MediaWorkStatusBar";
import {
  loadExplorerState,
  saveExpandedPaths,
  saveSelectedPath,
} from "./lib/explorerStateStore";

function App() {
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(
    null,
  );
  const [initialExpandedPaths, setInitialExpandedPaths] = useState<
    string[] | null
  >(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadExplorerState()
      .then((state) => {
        if (cancelled) return;
        setInitialExpandedPaths(state.expandedPaths);
        setSelectedFolderPath(state.selectedPath);
      })
      .catch(() => {
        if (!cancelled) setInitialExpandedPaths([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectFolder = useCallback((path: string) => {
    setSelectedFolderPath(path);
    void saveSelectedPath(path).catch(() => {
      /* disk write failed; in-memory state still updated */
    });
  }, []);

  const handleExpandedChange = useCallback((paths: string[]) => {
    void saveExpandedPaths(paths).catch(() => {
      /* disk write failed; in-memory state still updated */
    });
  }, []);

  return (
    <div className="flex h-screen overflow-hidden bg-[#0b0c0f] text-zinc-100">
      <aside
        id="folder-tree-panel"
        className={`flex shrink-0 flex-col overflow-hidden transition-[width] duration-200 ease-out ${
          sidebarCollapsed ? "w-0 min-w-0" : "w-60"
        }`}
        aria-label="Folder tree"
        aria-hidden={sidebarCollapsed}
      >
        <div className="flex w-60 items-center justify-between px-3 pb-1 pt-3">
          <span className="select-none text-sm font-semibold tracking-tight text-zinc-100">
            BetterBridge
          </span>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-md text-xs text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200"
            onClick={() => setSidebarCollapsed(true)}
            aria-expanded={!sidebarCollapsed}
            aria-controls="folder-tree-panel"
            title="Hide sidebar"
          >
            ◀︎
          </button>
        </div>
        <div className="min-h-0 w-60 flex-1 overflow-y-auto overflow-x-hidden pb-2">
          <p className="m-0 select-none px-3 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
            Folders
          </p>
          {initialExpandedPaths !== null && (
            <SystemExplorer
              selectedPath={selectedFolderPath}
              onSelectFolder={selectFolder}
              initialExpandedPaths={initialExpandedPaths}
              onExpandedChange={handleExpandedChange}
            />
          )}
        </div>
      </aside>

      {sidebarCollapsed && (
        <div className="flex shrink-0 flex-col pl-2 pt-3">
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-md text-xs text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200"
            onClick={() => setSidebarCollapsed(false)}
            aria-expanded={false}
            aria-controls="folder-tree-panel"
            title="Show sidebar"
          >
            ▶︎
          </button>
        </div>
      )}

      <main
        id="file-browser-main"
        className="flex min-h-0 min-w-0 flex-1 flex-col p-2"
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/[0.07] bg-[#141519] shadow-[0_0_0_1px_rgba(0,0,0,0.4)]">
          <FileList
            folderPath={selectedFolderPath}
            libraryRoot={selectedFolderPath}
          />
        </div>
      </main>

      <MediaWorkStatusBar />
    </div>
  );
}

export default App;
