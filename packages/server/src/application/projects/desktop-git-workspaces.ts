import {
  createChildAgentWorktreeManager,
  type GitRunner,
} from "@vykor/agent-runtime";

/** Reuse the safe child-worktree manager and retain the desktop's exact, already-selected branch name. */
export async function createDesktopGitWorktree(input: {
  cwd: string;
  configDir: string;
  slug: string;
  branch: string;
  runGit: GitRunner;
  reuse?: boolean;
  /** Original creation plan: the branch was absent when this commit was reserved. */
  baseCommit?: string;
}) {
  const manager = createChildAgentWorktreeManager({
    cwd: input.cwd,
    configDir: input.configDir,
    runGit: async (args, cwd) => {
      if (args[0] !== "worktree" || args[1] !== "add") return input.runGit(args, cwd);
      if (input.baseCommit) {
        const ref = await input.runGit(["for-each-ref", "--format=%(objectname)", `refs/heads/${input.branch}`], cwd);
        if (ref.code !== 0) throw new Error("无法核对独立工作目录分支。");
        if (ref.stdout.trim()) {
          if (!input.reuse || ref.stdout.trim() !== input.baseCommit)
            throw new Error("独立工作目录分支已变化，不能继续创建。");
          return input.runGit(["worktree", "add", args[4]!, input.branch], cwd);
        }
      }
      return input.runGit(["worktree", "add", "-b", input.branch, args[4]!, input.baseCommit ?? args[5]!], cwd);
    },
  });
  if (!(await manager.isGitRepo()))
    throw new Error("项目不是 Git 仓库，不能创建独立工作目录。");
  const result = await manager.create(input.slug);
  if (!result.created && (!input.reuse || result.branch !== input.branch))
    throw new Error("独立工作目录已存在，且无法核对其分支。");
  return { ...result, branch: input.branch };
}
