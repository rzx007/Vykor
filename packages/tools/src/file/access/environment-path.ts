import type { ToolContext } from "@vykor/agent-contracts";
import type { EnvironmentPathOperation, ExecutionEnvironmentHandle } from "@vykor/environment";
import { canonicalHostPath } from "@vykor/execution-node";
import { resolveManagedHistoryPath } from "@vykor/host-config/paths";
import { posix, win32 } from "node:path";

import { resolveToolPath } from "../path.js";

export async function resolveToolPathInContext(
  rawPath: string,
  context: ToolContext,
  operation: EnvironmentPathOperation,
): Promise<string> {
  rawPath = await resolveManagedHistoryPath(rawPath);
  if (context.environment) {
    return (await context.environment.paths.resolve(rawPath, operation))
      .executionPath;
  }
  return resolveToolPath(rawPath, context.cwd);
}

/** Resolve existing ancestors in the filesystem that will perform the operation. */
export async function canonicalExecutionPath(
  target: string,
  environment?: ExecutionEnvironmentHandle,
  signal?: AbortSignal,
): Promise<string> {
  if (environment?.workspace.kind !== "wsl") return canonicalHostPath(target, signal);
  const resolver = environment.paths;
  if (!resolver.canonicalize) throw new Error("Cannot verify actual path in WSL");
  let ancestor = target;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const canonical = await resolver.canonicalize(ancestor, signal);
      return posix.resolve(canonical, posix.relative(ancestor, target));
    } catch (error) {
      const parent = posix.dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

/** Classify actual targets using the execution environment's filesystem and path rules. */
export async function outsideResolvedWorkspacePaths(paths: readonly string[], context: ToolContext): Promise<string[]> {
  if (!paths.length) return [];
  const environment = context.environment;
  const path = environment?.workspace.kind === "wsl" || process.platform !== "win32" ? posix : win32;
  const canonicalize = (target: string) => canonicalExecutionPath(target, environment, context.abortSignal);
  const root = await canonicalize(environment?.workspace.executionRoot ?? context.cwd);
  const external: string[] = [];
  for (const target of paths) {
    const actual = await canonicalize(target);
    const relative = path.relative(root, actual);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) external.push(actual);
  }
  return external;
}

export function workspacePathArgument(key: string, operation: EnvironmentPathOperation, resource?: RegExp) {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const raw = input[key];
    if (typeof raw !== "string" || !raw || resource?.test(raw)) return [];
    const target = await resolveToolPathInContext(raw, context, operation);
    return outsideResolvedWorkspacePaths([target], context);
  };
}
