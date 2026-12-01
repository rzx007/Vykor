import { execFile } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { computeChildAgentWorktreeBaseDir, type GitRunner } from "@vykor/agent-runtime";
import { resolveGitRepository } from "@vykor/host-config";
import { hostPathToWslPath, wslPathToHostPath } from "@vykor/sandbox";
import { createDesktopGitWorktree } from "./desktop-git-workspaces.js";

const runFile = promisify(execFile);
type GitEnvironment = { kind: "native" | "wsl"; distribution?: string };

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

export async function prepareOrdinaryWorkspace(input: {
  id: string; cwd: string; settingsRoot?: string; dataRoot: string;
  location: "current" | "worktree"; environment: GitEnvironment; assertCurrent(): void;
}): Promise<{ id: string; path: string; branch: string; baseCommit: string; managedByDaemon: true; environment: GitEnvironment } | undefined> {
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
  const pathForGit = input.environment.kind === "wsl" ? hostPathToWslPath : (path: string) => path;
  const runGit: GitRunner = async (args, cwd) => {
    try {
      const adding = args[0] === "worktree" && args[1] === "add";
      if (adding) {
        await verifyOrdinaryDirectory(dirname(input.cwd));
        await verifyOrdinaryDirectory(input.settingsRoot!);
        if (relative(input.cwd, args[4]!) !== "") throw new Error("Git 目标与创建记录不一致。");
        input.assertCurrent();
        args = [...args.slice(0, 4), pathForGit(args[4]!), ...args.slice(5)];
      }
      const command = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", pathForGit(cwd), ...args];
      const wsl = input.environment.kind === "wsl";
      const distribution = input.environment.distribution;
      const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"])
        delete (env as NodeJS.ProcessEnv)[key];
      const { stdout } = await runFile(wsl ? "wsl.exe" : "git", wsl
        ? [...(distribution ? ["--distribution", distribution] : []), "--exec", "git", ...command] : command,
      { env, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      return { code: 0, stdout: wsl && args[1] === "list" ? stdout.replace(/^worktree (.+)$/gm,
        (line, path: string) => wslPathToHostPath(path.trim()) ? "worktree " + wslPathToHostPath(path.trim()) : line) : stdout, stderr: "" };
    } catch (error) {
      input.assertCurrent();
      return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
  };
  const branch = `worktree-${input.id}`;
  const head = await runGit(["rev-parse", "HEAD"], input.settingsRoot);
  const baseCommit = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseCommit)) throw new Error("无法核对 Git 项目的 HEAD。");
  const tree = await createDesktopGitWorktree({
    cwd: input.settingsRoot, configDir: input.dataRoot, slug: input.id, branch, runGit, reuse: true,
  });
  if (relative(input.cwd, tree.path) !== "") throw new Error("Git 返回了其他工作目录。");
  await verifyOrdinaryDirectory(tree.path);
  const top = await runGit(["rev-parse", "--show-toplevel"], tree.path);
  const currentBranch = await runGit(["symbolic-ref", "--short", "HEAD"], tree.path);
  const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const [projectGit, worktreeGit] = await Promise.all([runGit(commonDir, input.settingsRoot), runGit(commonDir, tree.path)]);
  if ([top, currentBranch, projectGit, worktreeGit].some(result => result.code !== 0) ||
      top.stdout.trim().replace(/\\/g, "/").toLowerCase() !== pathForGit(tree.path).replace(/\\/g, "/").toLowerCase() ||
      currentBranch.stdout.trim() !== branch || projectGit.stdout.trim() !== worktreeGit.stdout.trim())
    throw new Error("Git 工作目录、当前分支或主仓库登记无法核对。");
  return { id: input.id, path: tree.path, branch, baseCommit, managedByDaemon: true, environment: input.environment };
}
