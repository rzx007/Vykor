import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";

it("reads actual persistent forks through their project grant without exposing Agent children", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vykor-fork-access-"));
  const instance = "fork-access-instance";
  const server = new VykorHttpServer({
    storePath: join(directory, "sessions.db"), token: instance, logger: () => {},
    settings: { model: "fixture", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" },
      agentEnvironment: { kind: "native" }, sandbox: { enabled: false } },
  });
  const { url } = await server.listen();
  const call = (path: string, token: string, body?: unknown) => fetch(url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: "Bearer " + token,
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const projects = [];
    for (const id of ["a", "b"]) {
      const path = join(directory, id);
      mkdirSync(path);
      writeFileSync(join(path, "README.md"), "workspace " + id);
      const project = await server.application.projects.inspect(path);
      projects.push(project);
      server.store.sessions.create({ id, projectId: project.id, cwd: path, model: "fixture",
        metadata: { runtime: { model: "fixture" } } });
    }
    const issued = await call("/session-access", instance, { projectIds: [projects[0]!.id] });
    const grant = await issued.json() as { token: string; id: string };
    const fork = async (id: string, input = {}) => {
      const response = await call(`/sessions/${id}/fork`, instance, input);
      expect(response.status).toBe(201);
      return (await response.json() as { session: { id: string; parentId: string; metadata: Record<string, unknown> } }).session;
    };
    const allowed = await fork("a");
    const nested = await fork(allowed.id);
    const outside = await fork("b");
    const temporary = await fork("a", { storage: "memory" });
    const child = server.store.sessions.create({
      id: "agent-child", parentId: allowed.id, projectId: projects[0]!.id,
      cwd: projects[0]!.path, model: "fixture", metadata: allowed.metadata,
    });
    const agent = server.store.sessions.create({
      id: "marked-child", parentId: "a", projectId: projects[0]!.id,
      cwd: projects[0]!.path, model: "fixture",
      metadata: { fork: { sourceSessionId: "a" }, childId: "worker", origin: "child_session" },
    });
    const listed = await (await call("/sessions?includeChildren=true", grant.token)).json() as {
      sessions: { id: string; metadata: Record<string, unknown> }[];
    };
    expect(listed.sessions.find(session => session.id === allowed.id)?.metadata.fork)
      .toEqual({ sourceSessionId: "a" });
    for (const session of [allowed, nested]) {
      expect(session.parentId).toBeTruthy();
      const snapshot = await call(`/sessions/${session.id}/state`, grant.token);
      expect(snapshot.status).toBe(200);
      expect(await snapshot.json()).toMatchObject({ session: { id: session.id, parentId: session.parentId } });
      const files = await call(`/sessions/${session.id}/files`, grant.token);
      expect(files.status, await files.text()).toBe(200);
      expect(await (await call(`/sessions/${session.id}/files/text?path=README.md`, grant.token)).json())
        .toMatchObject({ content: "workspace a" });
      expect((await call(`/events?sessionId=${session.id}`, grant.token)).status).toBe(200);
      const stream = await call(`/events/stream?sessionId=${session.id}&cursor=999999`, grant.token);
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(": connected");
      await reader.cancel();
    }
    for (const session of [outside, temporary, child, agent]) {
      for (const path of [`/sessions/${session.id}/state`, `/sessions/${session.id}/files`, `/events?sessionId=${session.id}`]) {
        expect((await call(path, grant.token)).status, path).toBe(403);
      }
    }
    expect((await call(`/sessions/${allowed.id}/fork`, grant.token, {})).status).toBe(403);
    expect((await call("/settings", grant.token)).status).toBe(403);
  } finally {
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
