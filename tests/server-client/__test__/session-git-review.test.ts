import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient } from "@rzx/client";
import { expect, it } from "vitest";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

it("reads staged, unstaged and untracked files from the daemon session's repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-session-git-review-"));
  const token = "git-review-instance";
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token, logger: () => {} });
  try {
    const repo = join(root, "agent", "same-name");
    const nested = join(repo, "nested");
    const desktopRepo = join(root, "desktop", "same-name");
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(desktopRepo, { recursive: true })]);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
    for (const [cwd, content] of [[repo, "agent original\n"], [desktopRepo, "desktop only\n"]] as const) {
      git(cwd, "init", "-q");
      await writeFile(join(cwd, "tracked.txt"), content);
      git(cwd, "add", "tracked.txt");
      git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "start");
    }
    await writeFile(join(repo, "tracked.txt"), "staged agent version\n");
    git(repo, "add", "tracked.txt");
    await writeFile(join(repo, "tracked.txt"), "unstaged agent version\n");
    await writeFile(join(repo, "untracked.txt"), "agent new file\n");
    const { url: baseUrl } = await server.listen();
    const client = new VykorClient({ baseUrl, token });
    const { id: sessionId } = await client.sessions.create({ cwd: nested, model: "fixture" });

    await expect(client.development.isRepository({ sessionId })).resolves.toMatchObject({ isRepository: true });
    const staged = await client.development.changes({ sessionId, scope: "staged" });
    expect(staged.files.map(({ path }) => path)).toEqual(["tracked.txt"]);
    expect(staged.rootPath.replaceAll("\\", "/")).toBe(repo.replaceAll("\\", "/"));
    await expect(client.development.changes({ sessionId, scope: "unstaged" })).resolves.toMatchObject({
      files: [{ path: "tracked.txt", status: "modified" }, { path: "untracked.txt", status: "untracked", additions: 1 }],
    });
    expect((await client.development.fileDiff({ sessionId, path: "tracked.txt", scope: "staged" })).patch).toContain("staged agent version");
    expect((await client.development.fileDiff({ sessionId, path: "untracked.txt" })).patch).toContain("agent new file");
    await expect(client.development.fileDiff({ sessionId, path: "../outside.txt" })).rejects.toMatchObject({ status: 400 });
    await expect(new VykorClient({ baseUrl }).development.isRepository({ sessionId })).rejects.toMatchObject({ status: 401 });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
