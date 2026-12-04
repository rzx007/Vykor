import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { computeChildAgentWorktreeBaseDir, type GitRunner } from "@vykor/agent-runtime";
import { resolveGitRepository } from "@vykor/host-config";
import { hostPathToWslPath } from "@vykor/sandbox";
import { createDesktopGitWorktree } from "./desktop-git-workspaces.js";
import { runWorkspaceGit, type WorkspaceGitEnvironment } from "./workspace-git.js";

type GitEnvironment = WorkspaceGitEnvironment;
export interface WorktreeDirectoryIdentity {
  device: string;
  inode: string;
  created?: string;
}
type WorkspaceInput = {
  id: string; cwd: string; settingsRoot?: string; dataRoot: string;
  location: "current" | "worktree"; environment: GitEnvironment; assertCurrent(): void;
};

export function ordinaryWorktreePath(projectPath: string, dataRoot: string, id: string): string {
  const repository = resolveGitRepository(projectPath);
  if (!repository) throw new Error("项目不是 Git 仓库，不能创建独立工作目录。");
  if (relative(projectPath, repository.root) !== "")
    throw new Error("独立工作目录需要授权整个 Git 仓库。");
  const path = join(computeChildAgentWorktreeBaseDir(repository.root, dataRoot), id);
  const fromProject = relative(repository.root, path);
  if (fromProject !== ".." && !fromProject.startsWith(".." + sep) && !isAbsolute(fromProject))
    throw new Error("独立工作目录必须在 Git 仓库之外。");
  return path;
}

export async function verifyOrdinaryDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) !== "")
    throw new Error("工作目录的实际路径已变化。");
}

export async function readWorktreeDirectoryIdentity(path: string): Promise<WorktreeDirectoryIdentity | undefined> {
  try {
    const stats = await lstat(path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("独立工作目录已被替换。");
    if (stats.ino <= 0n) throw new Error("文件系统无法核对原工作目录身份。");
    return {
      device: String(stats.dev), inode: String(stats.ino),
      ...(stats.birthtimeNs > 0n && { created: String(stats.birthtimeNs) }),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function matchesWorktreeDirectoryIdentity(expected: WorktreeDirectoryIdentity, actual: WorktreeDirectoryIdentity) {
  return expected.device === actual.device && expected.inode === actual.inode &&
    (expected.created === undefined || expected.created === actual.created);
}

export async function inspectOrdinaryWorktreeBase(input: WorkspaceInput): Promise<string | undefined> {
  if (!input.settingsRoot || input.location !== "worktree") return;
  const runGit = ordinaryGitRunner(input);
  const branch = await runGit(["for-each-ref", "--format=%(objectname)", `refs/heads/worktree-${input.id}`], input.settingsRoot);
  if (branch.code !== 0 || branch.stdout.trim()) throw new Error("独立工作目录的分支已存在，不能接管。");
  const head = await runGit(["rev-parse", "HEAD"], input.settingsRoot);
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(head.stdout.trim())) throw new Error("无法核对 Git 项目的 HEAD。");
  return head.stdout.trim();
}

export async function prepareOrdinaryWorkspace(input: WorkspaceInput & { baseCommit?: string }): Promise<{
  id: string; path: string; branch: string; baseCommit: string; managedByDaemon: true; environment: GitEnvironment;
  directoryIdentity?: WorktreeDirectoryIdentity;
} | undefined> {
  if (!input.settingsRoot || input.location === "worktree") {
    const parent = dirname(input.cwd);
    input.assertCurrent();
    await mkdir(parent, { recursive: true });
    await verifyOrdinaryDirectory(parent);
  }
  if (!input.settingsRoot) {
    input.assertCurrent();
    try { await mkdir(input.cwd); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await verifyOrdinaryDirectory(input.cwd);
    return;
  }
  if (input.location === "current") {
    await verifyOrdinaryDirectory(input.cwd);
    return;
  }
  if (ordinaryWorktreePath(input.settingsRoot, input.dataRoot, input.id) !== input.cwd)
    throw new Error("Git 仓库位置已变化。");
  const runGit = ordinaryGitRunner(input);
  const branch = `worktree-${input.id}`;
  const head = await runGit(["rev-parse", "HEAD"], input.settingsRoot);
  const baseCommit = input.baseCommit ?? head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseCommit)) throw new Error("无法核对 Git 项目的 HEAD。");
  const tree = await createDesktopGitWorktree({
    cwd: input.settingsRoot, configDir: input.dataRoot, slug: input.id, branch, runGit, reuse: true,
    baseCommit: input.baseCommit,
  });
  if (relative(input.cwd, tree.path) !== "") throw new Error("Git 返回了其他工作目录。");
  await verifyOrdinaryDirectory(tree.path);
  const top = await runGit(["rev-parse", "--show-toplevel"], tree.path);
  const currentBranch = await runGit(["symbolic-ref", "--short", "HEAD"], tree.path);
  const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const [projectGit, worktreeGit, worktreeHead] = await Promise.all([
    runGit(commonDir, input.settingsRoot), runGit(commonDir, tree.path), runGit(["rev-parse", "HEAD"], tree.path),
  ]);
  const pathForGit = input.environment.kind === "wsl" ? hostPathToWslPath : (path: string) => path;
  if ([top, currentBranch, projectGit, worktreeGit, worktreeHead].some(result => result.code !== 0) ||
      top.stdout.trim().replace(/\\/g, "/").toLowerCase() !== pathForGit(tree.path).replace(/\\/g, "/").toLowerCase() ||
      currentBranch.stdout.trim() !== branch || projectGit.stdout.trim() !== worktreeGit.stdout.trim() ||
      worktreeHead.stdout.trim() !== baseCommit)
    throw new Error("无法核对 Git 工作目录、分支、原始提交或主仓库登记。");
  const directoryIdentity = await readWorktreeDirectoryIdentity(tree.path).catch(() => undefined);
  return { id: input.id, path: tree.path, branch, baseCommit, managedByDaemon: true, environment: input.environment,
    ...(directoryIdentity && { directoryIdentity }) };
}

function ordinaryGitRunner(input: WorkspaceInput): GitRunner {
  const pathForGit = input.environment.kind === "wsl" ? hostPathToWslPath : (path: string) => path;
  return async (args, cwd) => {
    try {
      const adding = args[0] === "worktree" && args[1] === "add";
      if (adding) {
        await verifyOrdinaryDirectory(dirname(input.cwd));
        await verifyOrdinaryDirectory(input.settingsRoot!);
        const targetIndex = args[2] === "-b" ? 4 : 2;
        if (relative(input.cwd, args[targetIndex]!) !== "") throw new Error("Git 目标与创建记录不一致。");
        input.assertCurrent();
        args = args.map((argument, index) => index === targetIndex ? pathForGit(argument) : argument);
      }
    } catch (error) {
      input.assertCurrent();
      return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
    const result = await runWorkspaceGit(args, cwd, input.environment);
    if (result.code !== 0) input.assertCurrent();
    return result;
  };
}
