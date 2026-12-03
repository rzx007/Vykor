import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

it("lets the authorized Desktop project clean a real archived Git worktree through daemon HTTP", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-task-worktrees-"));
  const projectPath = join(root, "project");
  const otherPath = join(root, "other");
  const dataRoot = join(root, "config");
  const origin = "vykor-desktop://app";
  const instance = "worktree-fixture";
  const id = "ordinary-" + randomUUID();
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: projectPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  vi.stubEnv("VYKOR_CONFIG_DIR", dataRoot);
  let server: VykorHttpServer | undefined;
  try {
    mkdirSync(projectPath);
    mkdirSync(otherPath);
    git("init", "-q", "-b", "main");
    writeFileSync(join(projectPath, "file.txt"), "fixture\n");
    git("add", "file.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    const start = async () => {
      server = new VykorHttpServer({
        token: instance, storePath: join(root, "store.db"), logger: () => {},
        getSettingsForCwd: async () => ({ model: "test", agentEnvironment: { kind: "native" } }) as never,
      });
      return (await server.listen()).url;
    };
    let url = await start();
    const call = (path: string, access: string | Awaited<ReturnType<typeof openDesktopDocument>>, method = "GET", body?: object) =>
      fetch(url + path, {
        method,
        headers: {
          authorization: "Bearer " + (typeof access === "string" ? access : instance),
          [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
          ...(typeof access === "string" ? (access !== instance && { origin }) : access.headers),
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
    const a = await server!.application.projects.inspect(projectPath);
    const b = await server!.application.projects.inspect(otherPath);
    const owner = await openDesktopDocument(url, instance, origin, [a.id]);
    const stranger = await openDesktopDocument(url, instance, origin, [b.id]);
    const granted = await call("/session-access", instance, "POST", { origin, projectIds: [a.id], operations: ["create"] });
    expect(granted.status).toBe(201);
    const { token: ordinary } = await granted.json() as { token: string };
    const creation = await call("/sessions", owner, "POST", {
      id, libraryID: server!.store.libraryId, projectId: a.id, location: "worktree",
    });
    expect(creation.status).toBe(201);
    const { session } = await creation.json() as { session: { cwd: string } };
    const cleanup = "/worktrees/" + id + "/cleanup";

    const review = await call("/git/changes?sessionId=" + id, owner);
    expect(review.status, await review.clone().text()).toBe(200);
    expect((await review.json()).rootPath).toBe(session.cwd);

    expect((await call("/worktrees", ordinary)).status).toBe(403);
    expect(await (await call("/worktrees", stranger)).json()).toEqual({ worktrees: [] });
    expect((await call(cleanup, stranger, "POST", {})).status).toBe(404);
    expect(await (await call("/worktrees", owner)).json()).toMatchObject({
      worktrees: [{ id, path: session.cwd, projectId: a.id, active: true, cleanupAllowed: false }],
    });
    expect((await call(cleanup, owner, "POST", {})).status).toBe(409);
    expect((await call(cleanup, owner, "POST", { path: otherPath })).status).toBe(400);
    expect((await call("/sessions/" + id + "/worktree-cleared", instance, "POST", {})).status).toBe(404);
    expect((await call("/sessions/" + id, instance, "DELETE")).status).toBe(200);

    const trackedFile = join(session.cwd, "file.txt");
    const original = readFileSync(trackedFile);
    writeFileSync(trackedFile, "locally modified\n");
    expect((await call(cleanup, owner, "POST", {})).status).toBe(409);
    expect(existsSync(trackedFile)).toBe(true);
    writeFileSync(trackedFile, original);
    expect((await call("/worktrees/" + id + "/disposable", owner, "PATCH", { disposable: true })).status).toBe(204);
    const cleaned = await call(cleanup, owner, "POST", {});
    expect(cleaned.status, await cleaned.clone().text()).toBe(200);
    await cleaned.body?.cancel();
    expect(existsSync(session.cwd)).toBe(false);
    expect(git("show-ref", "--verify", "refs/heads/worktree-" + id)).toContain(id);
    expect(server!.store.sessions.get(id)?.metadata.desktop).not.toHaveProperty("worktree");

    await server!.close();
    url = await start();
    const renewed = await openDesktopDocument(url, instance, origin, [a.id]);
    expect((await call("/worktrees", owner)).status).toBe(401);
    expect(await (await call("/worktrees", renewed)).json()).toEqual({ worktrees: [] });
    expect(await (await call(cleanup, renewed, "POST", {})).json()).toEqual({ removed: true });
  } finally {
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
