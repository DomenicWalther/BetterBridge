import { useCallback, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderTree } from "./components/FolderTree";
import { FileList } from "./components/FileList";

function App() {
  const [rootPath, setRootPath] = useState<string | null>(null);
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(
    null,
  );

  const pickFolder = useCallback(async () => {
    const dir = await open({
      directory: true,
      multiple: false,
      title: "Open folder",
    });
    if (dir === null || Array.isArray(dir)) return;
    setRootPath(dir);
    setSelectedFolderPath(dir);
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-zinc-200 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-100">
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
          className="w-[280px] min-w-[200px] shrink-0 overflow-auto border-r border-zinc-300 bg-zinc-100 py-2 dark:border-zinc-700 dark:bg-zinc-900"
          aria-label="Folder tree"
        >
          <FolderTree
            rootPath={rootPath}
            selectedFolderPath={selectedFolderPath}
            onSelectFolder={setSelectedFolderPath}
          />
        </aside>
        <main className="min-w-0 flex-1 overflow-auto bg-zinc-50 p-3 px-4 dark:bg-zinc-950">
          <FileList folderPath={selectedFolderPath} />
        </main>
      </div>
    </div>
  );
}

export default App;
