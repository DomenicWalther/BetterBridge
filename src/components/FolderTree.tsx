import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { pathBasename } from "../lib/pathBasename";
import type { FsEntry } from "../types";

interface FolderTreeProps {
  rootPath: string | null;
  selectedFolderPath: string | null;
  onSelectFolder: (path: string) => void;
}

const rowBase =
  "flex cursor-pointer select-none items-center gap-1 rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/[0.06]";
const rowSelected =
  "bg-[rgba(57,108,216,0.18)] dark:bg-[rgba(57,108,216,0.35)]";

export function FolderTree({
  rootPath,
  selectedFolderPath,
  onSelectFolder,
}: FolderTreeProps) {
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [childrenByPath, setChildrenByPath] = useState<Record<string, FsEntry[]>>(
    {},
  );

  useEffect(() => {
    if (!rootPath) {
      setExpandedPaths(new Set());
      setChildrenByPath({});
      return;
    }
    setExpandedPaths(new Set([rootPath]));
    let cancelled = false;
    void (async () => {
      try {
        const entries = await invoke<FsEntry[]>("list_directory", {
          path: rootPath,
        });
        if (cancelled) return;
        const dirs = entries.filter((e) => e.isDirectory);
        setChildrenByPath({ [rootPath]: dirs });
      } catch {
        if (!cancelled) setChildrenByPath({ [rootPath]: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rootPath]);

  const toggleExpand = useCallback((path: string, e: React.MouseEvent) => {
    e.stopPropagation();
    let collapsing = false;
    setExpandedPaths((prev) => {
      if (prev.has(path)) {
        collapsing = true;
        const next = new Set(prev);
        next.delete(path);
        return next;
      }
      return new Set(prev).add(path);
    });
    if (collapsing) return;
    setChildrenByPath((prev) => {
      if (prev[path] !== undefined) return prev;
      void (async () => {
        try {
          const entries = await invoke<FsEntry[]>("list_directory", { path });
          const dirs = entries.filter((e) => e.isDirectory);
          setChildrenByPath((p) => ({ ...p, [path]: dirs }));
        } catch {
          setChildrenByPath((p) => ({ ...p, [path]: [] }));
        }
      })();
      return prev;
    });
  }, []);

  if (!rootPath) {
    return (
      <div className="px-3.5 py-3">
        <p className="m-0 text-sm text-zinc-600 dark:text-zinc-400">
          Open a folder to browse.
        </p>
      </div>
    );
  }

  return (
    <div className="px-0 py-2">
      <div
        className={`${rowBase} font-semibold ${selectedFolderPath === rootPath ? rowSelected : ""}`}
        onClick={() => onSelectFolder(rootPath)}
      >
        <button
          type="button"
          className="flex h-[22px] w-[22px] shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-[10px] text-zinc-700 hover:bg-black/10 dark:text-zinc-300 dark:hover:bg-white/10"
          aria-expanded={expandedPaths.has(rootPath)}
          onClick={(e) => toggleExpand(rootPath, e)}
        >
          {expandedPaths.has(rootPath) ? "▼" : "▶"}
        </button>
        <span className="min-w-0 truncate">{pathBasename(rootPath)}</span>
      </div>
      {expandedPaths.has(rootPath) && (
        <FolderBranch
          parentDirs={childrenByPath[rootPath] ?? []}
          depth={1}
          expandedPaths={expandedPaths}
          childrenByPath={childrenByPath}
          selectedFolderPath={selectedFolderPath}
          onSelectFolder={onSelectFolder}
          onToggleExpand={toggleExpand}
        />
      )}
    </div>
  );
}

interface FolderBranchProps {
  parentDirs: FsEntry[];
  depth: number;
  expandedPaths: Set<string>;
  childrenByPath: Record<string, FsEntry[]>;
  selectedFolderPath: string | null;
  onSelectFolder: (path: string) => void;
  onToggleExpand: (path: string, e: React.MouseEvent) => void;
}

function FolderBranch({
  parentDirs,
  depth,
  expandedPaths,
  childrenByPath,
  selectedFolderPath,
  onSelectFolder,
  onToggleExpand,
}: FolderBranchProps) {
  return (
    <div>
      {parentDirs.map((entry) => {
        const expanded = expandedPaths.has(entry.path);
        const childDirs = childrenByPath[entry.path];
        const hasLoadedChildren = childDirs !== undefined;
        const showChevron = !hasLoadedChildren || childDirs.length > 0;

        return (
          <div key={entry.path}>
            <div
              className={`${rowBase} ${selectedFolderPath === entry.path ? rowSelected : ""}`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => onSelectFolder(entry.path)}
            >
              {showChevron ? (
                <button
                  type="button"
                  className="flex h-[22px] w-[22px] shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-[10px] text-zinc-700 hover:bg-black/10 dark:text-zinc-300 dark:hover:bg-white/10"
                  aria-expanded={expanded}
                  onClick={(e) => onToggleExpand(entry.path, e)}
                >
                  {expanded ? "▼" : "▶"}
                </button>
              ) : (
                <span className="inline-block w-[22px] shrink-0" />
              )}
              <span className="min-w-0 truncate">{entry.name}</span>
            </div>
            {expanded && !hasLoadedChildren && (
              <div
                className="pb-1 pt-0.5 text-sm text-zinc-500 dark:text-zinc-500"
                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
              >
                …
              </div>
            )}
            {expanded && hasLoadedChildren && childDirs.length > 0 && (
              <FolderBranch
                parentDirs={childDirs}
                depth={depth + 1}
                expandedPaths={expandedPaths}
                childrenByPath={childrenByPath}
                selectedFolderPath={selectedFolderPath}
                onSelectFolder={onSelectFolder}
                onToggleExpand={onToggleExpand}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
