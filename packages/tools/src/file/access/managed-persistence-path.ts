import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import type { ExecutionEnvironmentHandle, ResolvedEnvironmentPath } from "@vykor/environment";
import { canonicalHostPath } from "@vykor/execution-node";
import { getProjectMemoryDir, resolvePaths } from "@vykor/host-config";
import { canonicalExecutionPath } from "./environment-path.js";

export type ManagedPersistencePathKind = "global-instructions" | "user-profile" | "project-memory";

export function managedPersistencePathKind(
  filePath: string,
  cwd: string,
): ManagedPersistencePathKind | null {
  return classifyPath(filePath, managedPaths(cwd));
}

function managedPaths(cwd: string) {
  const { globalInstructionsFilePath, soulFilePath, userProfileFilePath } = resolvePaths();
  return {
    files: [
      [globalInstructionsFilePath, "global-instructions"],
      [soulFilePath, "global-instructions"],
      [userProfileFilePath, "user-profile"],
    ] as ReadonlyArray<readonly [string, ManagedPersistencePathKind]>,
    memoryDir: getProjectMemoryDir(cwd),
  };
}

function classifyPath(filePath: string, paths: ReturnType<typeof managedPaths>): ManagedPersistencePathKind | null {
  const target = normalizePath(resolve(filePath));
  const file = paths.files.find(([path]) => normalizePath(path) === target);
  if (file) return file[1];
  const fromMemoryDir = relative(normalizePath(paths.memoryDir), target);
  return (fromMemoryDir !== ".." && !fromMemoryDir.startsWith(".." + sep) && !isAbsolute(fromMemoryDir))
    ? "project-memory" : null;
}

export async function resolvedManagedPersistencePathKind(
  filePath: string,
  cwd: string,
  environment?: ExecutionEnvironmentHandle,
  resolved?: ResolvedEnvironmentPath,
  signal?: AbortSignal,
): Promise<ManagedPersistencePathKind | null> {
  const paths = managedPaths(environment?.workspace.hostRoot ?? cwd);
  const wsl = environment?.workspace.kind === "wsl";
  const mappedHostPath = wsl ? resolved?.hostPath ?? environment.paths.toHostPath?.(filePath) : filePath;
  const direct = mappedHostPath && classifyPath(mappedHostPath, paths);
  if (direct) return direct;

  // Resolve WSL links before translating them, which also covers links from
  // the distro filesystem into mounts on the host.
  const actual = await canonicalExecutionPath(filePath, environment, signal);
  let hostPath: string | undefined = actual;
  if (wsl) {
    hostPath = actual === filePath
      ? mappedHostPath
      : environment.paths.toHostPath?.(actual) ?? (await environment.paths.resolve(actual, "write")).hostPath;
  }
  const destinations = [...new Set([mappedHostPath, hostPath].filter((path): path is string => !!path))];
  if (!destinations.length) return null;
  const canonicalTargets = wsl
    ? await Promise.all(destinations.map(path => canonicalHostPath(path, signal)))
    : [actual];
  for (const target of canonicalTargets) {
    const kind = classifyPath(target, paths);
    if (kind) return kind;
  }

  const [files, memoryDir] = await Promise.all([
    Promise.all(paths.files.map(async ([path, kind]) => [await canonicalManagedPath(path, signal), kind] as const)),
    canonicalManagedPath(paths.memoryDir, signal),
  ]);
  for (const target of canonicalTargets) {
    const kind = classifyPath(target, { files, memoryDir });
    if (kind) return kind;
  }

  return null;
}

async function canonicalManagedPath(path: string, signal?: AbortSignal): Promise<string> {
  try {
    return await canonicalHostPath(path, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Malformed configured paths still match by name but have no usable alias.
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENOTSUP") return path;
    throw error;
  }
}

function normalizePath(path: string): string {
  if (process.platform !== "win32") return path;
  const withoutDevicePrefix = path
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/i, "");
  return normalize(withoutDevicePrefix).toLowerCase();
}
