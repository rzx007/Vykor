import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ProjectRecord, SessionRecord } from "@vykor/domain-contracts/sessions";
import type { SessionWorktreeCleanupState } from "@vykor/services";
import { TaskWorktreeService } from "../task-worktrees.js";

it("verifies the recorded Git directory and resumes only binding cleanup after removal", async () => {
  const temp = await mkdtemp(join(tmpdir(), "vykor-managed-cleanup-"));
  try {
    const root = await realpath(temp);
    const repo = join(root, "repo");
    const parent = join(root, "worktrees", "legacy");
    const tree = join(parent, "task-task");
    await mkdir(repo);
    await mkdir(parent, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "start");
    git("worktree", "add", "-b", "task", tree);
    const binding = { id: "task", path: tree, branch: "task" };
    const session: SessionRecord = {
      id: "session", projectId: "project", cwd: tree, title: "Task", model: "test",
      status: "archived", createdAt: 0, updatedAt: 0,
      metadata: { desktop: { worktree: binding, settingsRoot: repo } },
    };
    const project = { id: "project", path: repo, name: "Repo" } as ProjectRecord;
    const legacyFile = join(root, "git-settings.json");
    await writeFile(legacyFile, JSON.stringify({ version: 1, worktrees: [{
      ...binding, projectId: "project", projectPath: repo, sessionId: session.id,
      slug: "task-task", configDir: root, baseCommit: git("rev-parse", "HEAD"), disposable: false,
    }] }));
    let state: SessionWorktreeCleanupState | undefined;
    let bindingPresent = true;
    let changeDisposableOnEnter = false;
    const finish = vi.fn(() => { throw new Error("binding write failed"); });
    const options = {
      dataRoot: root, legacySettingsPath: legacyFile, assertReady: () => {},
      listSessions: () => [session], getSession: () => session, project: () => project,
      creation: () => undefined, busy: () => false,
      enter: () => {
        if (changeDisposableOnEnter && state) state = { ...state, disposable: false };
        return { release() {} };
      },
      readState: () => state,
      recordState: (_sessionId: string, next: SessionWorktreeCleanupState) => { state = next; },
      finish: () => {
        if (bindingPresent) finish();
        session.metadata = { desktop: { settingsRoot: repo } };
        state = { ...state!, status: "removed" };
      },
    };
    const service = new TaskWorktreeService(options);
    const denied = { allowsProject: () => false, assertCurrent() {} };
    expect(await service.list(denied)).toEqual([]);
    await expect(service.cleanup("task", denied)).rejects.toMatchObject({ status: 404 });
    await writeFile(join(tree, "dirty"), "user change");
    await expect(service.cleanup("task")).rejects.toThrow("未提交");
    expect(await readFile(join(tree, "dirty"), "utf8")).toBe("user change");
    await rm(join(tree, "dirty"));
    await service.setDisposable("task", true);
    changeDisposableOnEnter = true;
    await expect(service.cleanup("task")).rejects.toThrow("原绑定已变化");
    changeDisposableOnEnter = false;
    git("branch", "other");
    let authorizationChecks = 0;
    await expect(service.cleanup("task", {
      allowsProject: () => true,
      assertCurrent: () => {
        if (++authorizationChecks === 3) git("-C", tree, "switch", "other");
      },
    })).rejects.toThrow("分支与原绑定");
    git("-C", tree, "switch", "task");
    await expect(service.cleanup("task")).rejects.toThrow("binding write failed");
    expect(await service.list()).toMatchObject([{ directoryRemoved: true, cleanupAllowed: true }]);
    await mkdir(tree);
    await expect(new TaskWorktreeService(options).cleanup("task")).rejects.toThrow("重新出现");
    await rmdir(tree);
    bindingPresent = false;
    const restarted = new TaskWorktreeService(options);
    await expect(restarted.cleanup("task")).resolves.toEqual({ removed: true });
    await expect(restarted.cleanup("task")).resolves.toEqual({ removed: true });
    expect(await restarted.list()).toEqual([]);
    expect(git("show-ref", "refs/heads/task")).toContain("refs/heads/task");

    // An older installation may already have removed the directory without writing its binding.
    session.metadata = { desktop: { worktree: binding, settingsRoot: repo } };
    state = undefined;
    bindingPresent = true;
    await expect(restarted.cleanup("task")).rejects.toThrow("binding write failed");
    expect(state).toMatchObject({ status: "removing", missing: true });
    git("worktree", "add", tree, "task");
    await expect(restarted.cleanup("task")).rejects.toThrow("重新出现");
    expect(git("-C", tree, "branch", "--show-current")).toBe("task");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
