import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";

it("streams only permitted activity summaries, restores the current baseline, and closes on revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-activity-"));
  const instance = "test-instance";
  const server = new VykorHttpServer({
    storePath: join(root, "session.db"), token: instance, logger: () => {},
    settings: { model: "test", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" } },
  });
  const request = (path: string, token = instance, init?: RequestInit) => server.app.request(path, {
    ...init, headers: {
      "authorization": `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      "content-type": "application/json",
    },
  });
  const open = async (token: string) => {
    const response = await request("/session-sidebar/activity", token);
    expect(response.status).toBe(200);
    return response.body!.pipeThrough(new TextDecoderStream()).getReader();
  };
  const read = async (reader: Awaited<ReturnType<typeof open>>) => {
    const { value } = await reader.read();
    return JSON.parse(value!.split("\n").find(line => line.startsWith("data: "))!.slice(6));
  };
  const store = server.store;
  const emit = (event: Parameters<typeof store.conversations.appendEvent>[0]) => {
    server.application.events.broadcastEvent(store.conversations.appendEvent(event));
  };
  const commit = <T>(change: () => T) => {
    const cursor = store.conversations.latestEventSeq();
    const result = change();
    server.application.events.broadcastSince(cursor);
    return result;
  };
  try {
    await server.application.ready();
    const pathA = join(root, "a"), pathB = join(root, "b");
    mkdirSync(pathA); mkdirSync(pathB);
    const a = await server.application.projects.inspect(pathA);
    const b = await server.application.projects.inspect(pathB);
    store.sessions.create({ id: "public-a", cwd: pathA, projectId: a.id, model: "test", title: "A" });
    store.sessions.create({ id: "secret-b", cwd: pathB, projectId: b.id, model: "test", title: "B" });
    store.sessions.create({ id: "private-memory", cwd: pathA, projectId: a.id, model: "test", storage: "memory" });
    const pending = store.permissions.create({ sessionId: "public-a", toolName: "Write", payload: { hiddenData: "secret payload" } });
    const grant = await (await request("/session-access", instance, {
      method: "POST", body: JSON.stringify({ projectIds: [a.id] }),
    })).json();
    expect((await request("/session-sidebar/activity")).status).toBe(403);
    expect((await request("/events/stream", grant.token)).status).toBe(403);
    const reader = await open(grant.token);
    const baseline = await read(reader);
    expect(baseline).toMatchObject({ delivery: "baseline", libraryID: store.libraryId,
      sessions: [{ session: { id: "public-a" }, executionState: "needs_input", permissionId: pending.id }] });
    expect(JSON.stringify(baseline)).not.toMatch(/secret-b|private-memory|secret payload/);

    emit({ type: "session.deleted", payload: { sessionIds: ["secret-b"] } });
    store.permissions.reply({ requestId: pending.id, status: "approved" });
    emit({ type: "permission.replied", sessionId: "public-a", payload: { request: { private: "secret payload" } } });
    const live = await read(reader);
    expect(live).toMatchObject({ delivery: "live", sessions: [{ session: { id: "public-a" }, executionState: "idle" }] });
    expect(JSON.stringify(live)).not.toMatch(/secret-b|secret payload/);

    const goal = commit(() => store.goals.createGoal({ sessionId: "public-a", objective: "private goal text", maxAutoTurns: 2 }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running" }] });
    const run = commit(() => store.runs.createRun({ sessionId: "public-a", metadata: { goalId: goal.id } }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running", runId: run.id }] });
    commit(() => store.runs.updateRun(run.id, { status: "completed" }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running", runId: run.id }] });
    const question = commit(() => store.goals.updateGoal(goal.id, { expectedRevision: goal.revision,
      status: "waiting_user", wait: { kind: "user", questionId: "q1", question: "private question" } }));
    const attention = await read(reader);
    expect(attention).toMatchObject({ sessions: [{ executionState: "needs_input", attentionId: `goal:${goal.id}:question:q1` }] });
    expect(JSON.stringify(attention)).not.toMatch(/private question|private goal text/);
    await reader.cancel();

    const deletion = await open(grant.token);
    const recovered = await read(deletion);
    expect(recovered).toMatchObject({ delivery: "baseline", sessions: [{ executionState: "needs_input", activitySeq: attention.cursor }] });
    commit(() => store.goals.updateGoal(goal.id, { expectedRevision: question.revision, status: "completed", wait: null }));
    expect(await read(deletion)).toMatchObject({ sessions: [{ executionState: "completed" }] });
    const [closing, deletedSessionIds] = await Promise.all([
      read(deletion),
      server.application.commands.deleteSessionTree("public-a"),
    ]);
    expect(deletedSessionIds).toEqual(["public-a"]);
    const deleted = await read(deletion);
    expect(closing).toMatchObject({ delivery: "live", sessions: [{ session: { id: "public-a", status: "closing" } }] });
    expect(deleted).toMatchObject({ delivery: "live", removedSessionIds: ["public-a"], sessions: [] });
    expect(JSON.stringify([closing, deleted])).not.toMatch(/secret-b|private-memory|secret payload/);
    await deletion.cancel();

    const resumed = await open(grant.token);
    expect(await read(resumed)).toMatchObject({ delivery: "baseline", sessions: [] });
    commit(() => store.sessions.create({
      id: "visible-fork", projectId: a.id, cwd: pathA, model: "test", parentId: "secret-b",
      metadata: { fork: { sourceSessionId: "secret-b" } },
    }));
    const branch = await read(resumed);
    expect(branch).toMatchObject({ sessions: [{ session: { id: "visible-fork", metadata: { fork: true } } }] });
    expect(JSON.stringify(branch)).not.toContain("secret-b");
    expect((await request(`/session-access/${grant.id}`, instance, { method: "DELETE" })).status).toBe(204);
    expect((await resumed.read()).done).toBe(true);
    expect((await request("/session-sidebar/activity", grant.token)).status).toBe(401);
  } finally {
    await server.close();
    rmSync(root, { force: true, recursive: true });
  }
}, 15_000);
