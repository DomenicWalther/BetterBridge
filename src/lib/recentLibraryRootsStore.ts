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
    if (!Array.isArray(val)) return [];
    return val.filter((p): p is string => typeof p === "string");
  } catch {
    return [];
  }
}

export async function saveRecentRoots(paths: string[]): Promise<void> {
  const store = await getStore();
  await store.set(RECENT_LIBRARY_ROOTS_KEY, paths);
}
