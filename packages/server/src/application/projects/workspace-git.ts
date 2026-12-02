import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { promisify } from "node:util";

import { hostPathToWslPath, wslPathToHostPath } from "@vykor/sandbox";
import type { ProjectGitState } from "@vykor/domain-contracts/sessions";

import { isDaemonDirectory } from "./project-application-service.js";

const runFile = promisify(execFile);

export type WorkspaceGitEnvironment = { kind: "native" | "wsl"; distribution?: string };
type ProjectGitScope = { exactRoot?: boolean; assertCurrent?: () => void };

export class GitRepositoryOutsideProject extends Error {
  constructor() { super("Git 仓库不在已登记项目的目录内。"); }
}

export function readWorkspaceGitEnvironment(settings: Record<string, unknown>): WorkspaceGitEnvironment {
  const environment = settings.agentEnvironment as WorkspaceGitEnvironment | undefined;
  return environment?.kind === "wsl" ? { kind: "wsl", distribution: environment.distribution } : { kind: "native" };
}

function wslArguments(environment: WorkspaceGitEnvironment, command: string, args: string[]): string[] {
  return [...(environment.distribution ? ["--distribution", environment.distribution] : []), "--exec", command, ...args];
}

export async function workspaceDirectoryAvailable(cwd: string, environment: WorkspaceGitEnvironment): Promise<boolean> {
  try {
    if (!await isDaemonDirectory(cwd)) return false;
    if (environment.kind === "wsl") await runFile("wsl.exe", wslArguments(environment, "/bin/test", ["-d", hostPathToWslPath(cwd)]), {
      windowsHide: true, timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function runWorkspaceGit(
  args: string[], cwd: string, environment: WorkspaceGitEnvironment, { maxBuffer = 4 * 1024 * 1024 } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const wsl = environment.kind === "wsl";
    const command = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", wsl ? hostPathToWslPath(cwd) : cwd, ...args];
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"])
      delete env[key];
    const { stdout, stderr } = await runFile(wsl ? "wsl.exe" : "git",
      wsl ? wslArguments(environment, "git", command) : command,
      { env, windowsHide: true, timeout: 30_000, maxBuffer });
    return {
      code: 0, stderr,
      stdout: wsl && args[0] === "worktree" && args[1] === "list" && !args.includes("-z") ? stdout.replace(/^worktree (.+)$/gm, (line, path: string) => {
        const hostPath = wslPathToHostPath(path.trim());
        return hostPath ? `worktree ${hostPath}` : line;
      }) : stdout,
    };
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return { code: typeof code === "number" ? code : 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

const localBranches = ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"];

function branchLines(output: string): string[] {
  return output.split(/\r?\n/).filter(Boolean);
}

export async function scopedWorkspaceGit(
  cwd: string, environment: WorkspaceGitEnvironment, worktreeRoot = cwd, metadataRoot = worktreeRoot,
) {
  const repo = await runWorkspaceGit(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], cwd, environment);
  if (repo.code !== 0) return undefined;

  const [workspace, project] = await Promise.all([realpath(worktreeRoot), realpath(metadataRoot)]);
  const paths = branchLines(repo.stdout);
  const [worktree, metadata, common] = paths.map(path => environment.kind === "wsl" ? wslPathToHostPath(path) : path);
  if (paths.length !== 3 || !worktree || !metadata || !common || ![worktree, metadata, common].every(isAbsolute))
    throw new GitRepositoryOutsideProject();

  const directories = await Promise.all([realpath(worktree), realpath(metadata), realpath(common)]).catch(() => undefined);
  if (!directories) throw new GitRepositoryOutsideProject();
  const [root, gitDir, commonDir] = directories;
  if (relative(workspace, root) !== "" || [gitDir, commonDir].some(path => {
    const fromProject = relative(project, path);
    return fromProject === ".." || fromProject.startsWith(`..${sep}`) || isAbsolute(fromProject);
  })) throw new GitRepositoryOutsideProject();

  const gitPath = (path: string) => environment.kind === "wsl" ? hostPathToWslPath(path) : path;
  return { root, args: [`--git-dir=${gitPath(gitDir)}`, `--work-tree=${gitPath(root)}`] };
}

async function projectGitArguments(cwd: string, environment: WorkspaceGitEnvironment, exactRoot?: boolean) {
  if (exactRoot) return (await scopedWorkspaceGit(cwd, environment))?.args;
  const repo = await runWorkspaceGit(["rev-parse", "--show-toplevel"], cwd, environment);
  return repo.code === 0 ? [] : undefined;
}

export async function readProjectGit(cwd: string, environment: WorkspaceGitEnvironment, scope: ProjectGitScope = {}): Promise<ProjectGitState> {
  scope.assertCurrent?.();
  const git = await projectGitArguments(cwd, environment, scope.exactRoot);
  scope.assertCurrent?.();
  if (!git) return { git: false, branch: null, branches: [] };
  const [head, refs] = await Promise.all([
    runWorkspaceGit([...git, "symbolic-ref", "--quiet", "--short", "HEAD"], cwd, environment),
    runWorkspaceGit([...git, ...localBranches], cwd, environment),
  ]);
  scope.assertCurrent?.();
  return { git: true, branch: head.stdout.trim() || null, branches: branchLines(refs.stdout) };
}

export async function changeProjectBranch(cwd: string, environment: WorkspaceGitEnvironment, input: unknown, create: boolean, scope: ProjectGitScope = {}): Promise<void> {
  scope.assertCurrent?.();
  const requested = typeof input === "string" ? input.trim() : "";
  if (!requested || requested.startsWith("-") || /[\x00-\x1f\x7f]/.test(requested) ||
      (await runWorkspaceGit(["check-ref-format", `refs/heads/${requested}`], cwd, environment)).code !== 0) {
    throw new Error("分支名称无效。");
  }

  const git = scope.exactRoot ? await projectGitArguments(cwd, environment, true) : [];
  if (!git) throw new Error("项目目录不在 Git 仓库内。");
  const refs = await runWorkspaceGit([...git, ...localBranches], cwd, environment);
  if (refs.code !== 0) throw new Error(refs.stderr || "无法读取本地分支。");
  const branches = new Set(branchLines(refs.stdout));
  let branch = requested;
  if (create) {
    for (let suffix = 2; branches.has(branch); suffix++) branch = `${requested}-${suffix}`;
  } else if (!branches.has(branch)) {
    throw new Error("无法找到要切换的本地分支。");
  }
  scope.assertCurrent?.();
  const switched = await runWorkspaceGit([...git, "switch", ...(create ? ["-c", branch] : ["--no-guess", branch])], cwd, environment);
  if (switched.code !== 0) throw new Error(switched.stderr || "无法切换 Git 分支。");
}
