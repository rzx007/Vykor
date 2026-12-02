import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolContext, ToolResult } from "@vykor/agent-contracts";
import { outsideResolvedWorkspacePaths } from "../file/access/environment-path.js";

async function resolveWorkdir(input: unknown, context: ToolContext) {
  const workdir = typeof input === "string" ? input.trim() : "";
  const root = context.environment?.workspace.executionRoot ?? context.cwd;
  const resolved = await context.environment?.paths.resolve(workdir || root, "execute");
  return { root, workdir, resolved, cwd: resolved?.executionPath ?? (workdir ? resolve(root, workdir) : root) };
}

export async function outsideShellWorkspacePaths(input: Record<string, unknown>, context: ToolContext) {
  if (typeof input.workdir !== "string" || !input.workdir.trim()) return [];
  const directory = await resolveWorkdir(input.workdir, context);
  return outsideResolvedWorkspacePaths([directory.cwd], context);
}

/** Keep the job's owner directory separate from its process launch directory. */
export async function resolveShellDirectory(input: unknown, context: ToolContext) {
  const directory = await resolveWorkdir(input, context);
  const approvedExecutionCwd = context.approvedWorkspacePaths?.[0];
  const rel = directory.resolved ? undefined : relative(directory.root, directory.cwd);
  if (!approvedExecutionCwd && (directory.resolved ? directory.resolved.mountPurpose !== "workspace"
    : rel === ".." || rel?.startsWith(`..${sep}`) || (rel && isAbsolute(rel)))) {
    const error: ToolResult = {
      content: [{ type: "text", text: `Shell workdir is outside the workspace: ${directory.cwd}` }],
      isError: true, failureKind: "policy", executionState: "not_started",
    };
    return { error };
  }
  const cwd = approvedExecutionCwd ?? directory.cwd;
  return {
    cwd,
    atSessionRoot: cwd === directory.root,
    launch: {
      cwd: context.environment?.workspace.hostRoot ?? context.cwd,
      ...(directory.workdir ? { executionCwd: cwd } : {}),
      ...(approvedExecutionCwd ? { approvedExecutionCwd } : {}),
      ...(context.environment ? { processExecutor: context.environment.process } : {}),
      ...(context.abortSignal ? { signal: context.abortSignal } : {}),
    },
  };
}
