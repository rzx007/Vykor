import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { runWorkspaceGit } from "../workspace-git.js";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(() => {}, { [promisify.custom]: exec }),
}));

it("leaves the NUL-delimited WSL worktree registration in Git's original path format", async () => {
  const stdout = "worktree /mnt/e/repo\0HEAD abc\0branch refs/heads/main\0\0";
  exec.mockResolvedValue({ stdout, stderr: "" });
  const result = await runWorkspaceGit(["worktree", "list", "--porcelain", "-z"], "E:\\repo", {
    kind: "wsl", distribution: "Debian",
  });
  expect(result.stdout).toBe(stdout);
  expect(exec).toHaveBeenCalledWith("wsl.exe", expect.arrayContaining(["Debian", "/mnt/e/repo", "-z"]), expect.any(Object));
});
