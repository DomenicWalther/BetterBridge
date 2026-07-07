export interface FsEntry {
  name: string
  path: string
  isDirectory: boolean
  /** Unix seconds from filesystem mtime; files only. */
  modifiedUnixSecs?: number | null
}

export interface SystemRoot {
  name: string
  path: string
  /** "user" for quick-access folders, "drive" for volume roots. */
  kind: "user" | "drive"
}

/** UI + filter dimension; persisted flags are pick/reject only. */
export type ImageFlag = "pick" | "reject" | "unflagged"
