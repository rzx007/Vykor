import { isAbsolute, join, relative, sep } from "node:path"

/** Identify the exact folder layout allocated by older Desktop versions. */
export function isLegacyOutsideProjectWorkspacePath(path: string, documentsDir: string): boolean {
  if (!isAbsolute(path) || !isAbsolute(documentsDir)) return false
  const [day = "", slot = "", extra] = relative(join(documentsDir, "Vykor"), path).split(sep)
  return extra === undefined && /^\d{4}-\d{2}-\d{2}$/.test(day) && /^x[1-9]\d*$/.test(slot)
}
