export type PatchPathStyle = "windows" | "posix";

export const PATCH_DEV_NULL = "/dev/null";

export function isDevNullPath(raw: string): boolean {
  return raw === PATCH_DEV_NULL;
}

/** Strip the diff prefix and validate spelling. The tool authorizes the resolved targets together. */
export function normalizePatchPath(raw: string, style: PatchPathStyle): string {
  if (raw.length === 0) throw new Error("Patch path must not be empty");
  if (raw.includes("\u0000")) throw new Error(`Patch path contains NUL: ${raw}`);
  if (raw.includes("\\")) throw new Error(`Patch path must use POSIX separators: ${raw}`);

  const path = raw.startsWith("a/") || raw.startsWith("b/") ? raw.slice(2) : raw;

  if (path.length === 0) throw new Error(`Patch path is empty after prefix: ${raw}`);
  if (isDevNullPath(path)) throw new Error(`Invalid patch target: ${raw}`);
  if (/^[a-z]:/i.test(path) && (style !== "windows" || !/^[a-z]:\//i.test(path))) {
    throw new Error(`Invalid patch drive path: ${raw}`);
  }
  if (path.startsWith("//") && (style !== "windows" || !/^\/\/[^/?\.][^/]*\/[^/]+\/.+/.test(path))) {
    throw new Error(`Invalid patch UNC path: ${raw}`);
  }

  const segments = path.replace(/^(?:[a-z]:\/|\/\/?)/i, "").split("/");
  if (segments.some((segment) => segment.length === 0)) {
    throw new Error(`Patch path contains an empty segment: ${raw}`);
  }
  if (segments.includes(".")) {
    throw new Error(`Patch path must not contain '.': ${raw}`);
  }
  return path;
}

/** 按执行环境判断路径身份：Windows 折叠大小写，POSIX/WSL 保持大小写敏感。 */
export function patchPathIdentity(path: string, style: PatchPathStyle): string {
  if (style !== "windows") return path;
  return path.replace(/\\/g, "/").toLowerCase();
}
