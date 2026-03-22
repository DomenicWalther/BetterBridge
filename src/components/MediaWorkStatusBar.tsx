import { useMediaWorkSnapshot } from "../lib/useMediaWorkSnapshot";

const formatQueue = (active: number, queued: number): string => {
  if (active === 0 && queued === 0) return "";
  const parts: string[] = [];
  if (active > 0) parts.push(`${active} running`);
  if (queued > 0) parts.push(`${queued} waiting`);
  return parts.join(" · ");
};

/**
 * Bottom-left activity: low-res (`ensure_thumbnail`) cache progress for the folder plus
 * IPC queues — low-res decodes vs full-res viewer decodes (`ensure_preview`).
 */
export const MediaWorkStatusBar = () => {
  const { thumbnail, preview, folder } = useMediaWorkSnapshot();

  const thumbLine = formatQueue(thumbnail.active, thumbnail.queued);
  const previewLine = formatQueue(preview.active, preview.queued);

  const folderIncomplete =
    folder.total > 0 && folder.ready < folder.total;
  const folderPct =
    folder.total > 0 ? Math.min(100, (folder.ready / folder.total) * 100) : 0;

  const anyPipeline =
    thumbnail.active + thumbnail.queued + preview.active + preview.queued > 0;

  const visible = folderIncomplete || anyPipeline;

  if (!visible) return null;

  const ariaParts: string[] = [];
  if (folderIncomplete) {
    ariaParts.push(
      `Caching low-res images ${folder.ready} of ${folder.total}`,
    );
  }
  if (thumbLine) ariaParts.push(`Low-res decode tasks: ${thumbLine}`);
  if (previewLine) ariaParts.push(`Full-res viewer tasks: ${previewLine}`);

  return (
    <div
      className="pointer-events-none fixed bottom-3 left-3 z-50 max-w-[min(22rem,calc(100vw-1.5rem))] rounded-lg border border-zinc-300 bg-white/95 px-3 py-2 text-xs shadow-lg backdrop-blur-sm dark:border-zinc-600 dark:bg-zinc-900/95"
      role="status"
      aria-live="polite"
      aria-label={ariaParts.join(". ") || "Media caching activity"}
    >
      {folderIncomplete ? (
        <div className="mb-2">
          <div className="mb-1 flex items-baseline justify-between gap-2 text-zinc-800 dark:text-zinc-100">
            <span className="font-medium">Low-res (strip)</span>
            <span className="tabular-nums text-zinc-600 dark:text-zinc-400">
              {folder.ready}/{folder.total}
            </span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700"
            aria-hidden
          >
            <div
              className="h-full rounded-full bg-blue-600 transition-[width] duration-300 ease-out dark:bg-blue-500"
              style={{ width: `${folderPct}%` }}
            />
          </div>
        </div>
      ) : null}

      {thumbLine ? (
        <p className="m-0 text-zinc-700 dark:text-zinc-300">
          <span className="font-medium text-zinc-800 dark:text-zinc-100">
            Low-res queue:{" "}
          </span>
          {thumbLine}
        </p>
      ) : null}

      {previewLine ? (
        <p
          className={`m-0 text-zinc-700 dark:text-zinc-300 ${thumbLine ? "mt-1" : ""}`}
        >
          <span className="font-medium text-zinc-800 dark:text-zinc-100">
            Full-res queue:{" "}
          </span>
          {previewLine}
        </p>
      ) : null}
    </div>
  );
};
