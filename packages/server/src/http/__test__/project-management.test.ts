import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadSettings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it } from "vitest";

import { VykorHttpServer } from "../server.js";

const environments = [
  { name: "native", distribution: undefined },
  ...(process.env.VYKOR_TEST_WSL_DIST ? [{ name: "WSL", distribution: process.env.VYKOR_TEST_WSL_DIST }] : []),
];

it.each(environments)("checks the $name daemon repo, picks a unique branch and reads the original repository after a lost reply", async ({ distribution }) => {
  const root = await mkdtemp(join(tmpdir(), "vykor-project-management-"));
  const cwd = join(root, "daemon", "shared");
  const desktop = join(root, "desktop", "shared");
  const token = "project-management-fixture";
  let server: VykorHttpServer | undefined;
  const git = (path: string, ...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
  try {
    for (const [path, branch] of [[cwd, "main"], [desktop, "desktop-main"]]) {
      await mkdir(path!, { recursive: true });
      git(path!, "init", "-q", "-b", branch!);
      git(path!, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "First commit");
    }
    git(cwd, "branch", "feature");
    const hook = join(cwd, ".git", "hooks", "post-checkout");
    await mkdir(join(cwd, ".git", "hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\ntouch unexpected-hook\n");
    await chmod(hook, 0o755);

    server = new VykorHttpServer({
      storePath: join(root, "store.db"), token, logger: () => {},
      ...(distribution ? { getSettingsForCwd: async () => ({ ...await loadSettings(), agentEnvironment: { kind: "wsl", distribution } }) } : {}),
    });
    const { url } = await server.listen();
    const call = (path: string, method = "GET", body?: object) => fetch(url + path, {
      method, headers: { authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const inspected = await (await call("/projects/inspect", "POST", { path: cwd })).json() as { project: { id: string; lastOpenedAt: number } };
    expect(inspected).toMatchObject({ project: { path: cwd, available: true }, git: true, branch: "main", branches: ["feature", "main"] });
    expect((await call("/projects/inspect", "POST", { path: "relative-directory" })).status).toBe(400);
    const lookup = `/projects/git?path=${encodeURIComponent(cwd)}`;
    const dropped = await call("/projects/branches/create", "POST", { path: cwd, branch: "feature" });
    expect(dropped.status).toBe(200);
    await dropped.body?.cancel();
    expect(await (await call(lookup)).json()).toMatchObject({ branch: "feature-2", branches: ["feature", "feature-2", "main"] });
    expect((await call("/projects/branches/checkout", "POST", { path: cwd, branch: "@{-1}" })).status).toBe(400);
    expect(await (await call("/projects/branches/checkout", "POST", { path: cwd, branch: "main" })).json()).toMatchObject({ branch: "main" });
    expect((await stat(join(cwd, "unexpected-hook")).catch(() => undefined))).toBeUndefined();
    expect(git(desktop, "branch", "--show-current")).toBe("desktop-main");

    await rm(cwd, { recursive: true, force: true });
    expect(await (await call("/projects")).json()).toMatchObject({ projects: [{ id: inspected.project.id, available: false }] });
    expect(await (await call(`/projects/${inspected.project.id}`, "DELETE")).json()).toMatchObject({ project: { available: false } });
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
