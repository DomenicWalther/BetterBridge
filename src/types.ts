export interface FsEntry {
  name: string
  path: string
  isDirectory: boolean
  /** Unix seconds from filesystem mtime; files only. */
  modifiedUnixSecs?: number | null
}

/** UI + filter dimension; persisted flags are pick/reject only. */
export type ImageFlag = "pick" | "reject" | "unflagged"
