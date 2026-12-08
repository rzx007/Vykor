import { isAbsolute, normalize, relative, resolve } from "node:path";
import { getProjectMemoryDir, resolvePaths } from "@vykor/host-config";

export type ManagedPersistencePathKind = "global-instructions" | "user-profile" | "project-memory";

export function managedPersistencePathKind(
  filePath: string,
  cwd: string,
): ManagedPersistencePathKind | null {
  const target = normalizePath(resolve(filePath));
  const { globalInstructionsFilePath, soulFilePath, userProfileFilePath } = resolvePaths();
  const userProfile = normalizePath(userProfileFilePath);
  if (target === userProfile) return "user-profile";
  if (target === normalizePath(globalInstructionsFilePath) || target === normalizePath(soulFilePath)) {
    return "global-instructions";
  }

  const memoryDir = normalizePath(resolve(getProjectMemoryDir(cwd)));
  const fromMemoryDir = relative(memoryDir, target);
  if (
    fromMemoryDir === "" ||
    (!fromMemoryDir.startsWith("..") && !isAbsolute(fromMemoryDir))
  ) {
    return "project-memory";
  }

  return null;
}

function normalizePath(path: string): string {
  if (process.platform !== "win32") return path;
  const withoutDevicePrefix = path
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/i, "");
  return normalize(withoutDevicePrefix).toLowerCase();
}
