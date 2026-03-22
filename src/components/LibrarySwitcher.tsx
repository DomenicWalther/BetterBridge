import { pathBasename } from "../lib/pathBasename";

export interface LibrarySwitcherProps {
  currentRoot: string | null;
  recentBelow: string[];
  onSelectRecent: (path: string) => void;
  errorMessage: string | null;
}

const rowBase =
  "flex w-full cursor-pointer select-none items-center gap-1 rounded px-2 py-1 text-left text-sm hover:bg-black/5 dark:hover:bg-white/[0.06]";
const rowSelected =
  "bg-[rgba(57,108,216,0.18)] dark:bg-[rgba(57,108,216,0.35)]";

export function LibrarySwitcher({
  currentRoot,
  recentBelow,
  onSelectRecent,
  errorMessage,
}: LibrarySwitcherProps) {
  return (
    <div className="flex flex-col gap-1 px-2 pb-2">
      {errorMessage ? (
        <div
          role="alert"
          className="rounded border border-red-400 bg-red-50 px-2 py-1.5 text-xs text-red-900 dark:border-red-700 dark:bg-red-950/40 dark:text-red-100"
        >
          {errorMessage}
        </div>
      ) : null}
      {currentRoot ? (
        <div
          className={`${rowBase} ${rowSelected} cursor-default`}
          title={currentRoot}
          aria-current="true"
        >
          <span className="min-w-0 flex-1 truncate font-medium">
            {pathBasename(currentRoot)}
          </span>
        </div>
      ) : null}
      {recentBelow.map((path) => {
        const base = pathBasename(path);
        return (
          <button
            key={path}
            type="button"
            className={rowBase}
            title={path}
            aria-label={`Open library ${base}`}
            onClick={() => onSelectRecent(path)}
          >
            <span className="min-w-0 flex-1 truncate">{base}</span>
          </button>
        );
      })}
    </div>
  );
}
