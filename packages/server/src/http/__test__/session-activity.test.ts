import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { DEFAULT_RETENTION_POLICY } from "@vykor/services";

it("rebuilds the sidebar from its baseline if pruning removed an unread archive event", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-activity-prune-"));
  const server = new VykorHttpServer({ storePath: join(root, "session.db"), token: "instance", logger: () => {} });
  try {
    await server.application.ready();
    const project = await server.application.projects.inspect(root);
    const { store, application } = server;
    for (const id of ["a", "b"]) store.sessions.create({ id, cwd: root, projectId: project.id, model: "test" });
    const headers = { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json" };
    const grant = await server.app.request("/session-access", {
      method: "POST", headers: { ...headers, authorization: "Bearer instance" },
      body: JSON.stringify({ projectIds: [project.id] }),
    });
    const { token } = await grant.json();
    const open = async () => (await server.app.request("/session-sidebar/activity", {
      headers: { ...headers, authorization: `Bearer ${token}` },
    })).body!.getReader();
    const stream = await open();
    await stream.read();
    const before = application.events.checkpoint();
    store.sessions.archive("a");
    application.events.broadcastSince(before);
    application.retention.run({ ...DEFAULT_RETENTION_POLICY, durableEventMaxAgeMs: 0 }, Date.now() + 1000);
    store.sessions.archive("b");
    application.events.broadcastSince(before);
    expect((await stream.read()).done).toBe(true);
    const restored = await open();
    const frame = new TextDecoder().decode((await restored.read()).value);
    expect(JSON.parse(frame.split("data: ")[1]!).sessions)
      .toContainEqual(expect.objectContaining({ session: expect.objectContaining({ id: "a", status: "archived" }) }));
    await restored.cancel();
  } finally { await server.close(); rmSync(root, { recursive: true, force: true }); }
});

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
  const open = async (token: string, resume?: string) => {
    const response = await server.app.request("/session-sidebar/activity", { headers: {
      authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      ...(resume && { "Last-Event-ID": resume }),
    } });
    expect(response.status).toBe(200);
    return response.body!.pipeThrough(new TextDecoderStream()).getReader();
  };
  const read = async (reader: Awaited<ReturnType<typeof open>>) => {
    const { value } = await reader.read();
    return JSON.parse(value!.split("\n").find(line => line.startsWith("data: "))!.slice(6));
  };
  const store = server.store;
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
    const suppliedSchedule = await request("/sessions/public-a/prompts", instance, {
      method: "POST",
      body: JSON.stringify({ items: [{ type: "text", text: "ordinary" }], runMetadata: { scheduledRunId: "untrusted" } }),
    });
    expect(suppliedSchedule.status).toBe(400);
    expect(JSON.stringify(await suppliedSchedule.json())).toContain("runMetadata.scheduledRunId");
    const reader = await open(grant.token);
    const baseline = await read(reader);
    expect(baseline).toMatchObject({ delivery: "baseline", libraryID: store.libraryId,
      sessions: [{ session: { id: "public-a" }, executionState: "needs_input", permissionId: pending.id }] });
    expect(JSON.stringify(baseline)).not.toMatch(/secret-b|private-memory|secret payload/);

    commit(() => store.conversations.appendEvent({ type: "session.deleted", payload: { sessionIds: ["secret-b"] } }));
    // reply 自身写入 permission.replied。补读会取回这条真实记录，无需再追加一次。
    commit(() => store.permissions.reply({ requestId: pending.id, status: "approved" }));
    const live = await read(reader);
    expect(live).toMatchObject({ delivery: "live", sessions: [{ session: { id: "public-a" }, executionState: "idle" }] });
    expect(JSON.stringify(live)).not.toMatch(/secret-b|secret payload/);

    const review = commit(() => store.permissions.create({
      sessionId: "public-a", toolName: "Write", payload: { approvalReview: { status: "reviewing" } },
    }));
    expect(await read(reader)).toMatchObject({ reminders: [] });
    commit(() => store.permissions.updatePayload(review.id, { approvalReview: { status: "ask_user" } }));
    expect(await read(reader)).toMatchObject({
      reminders: [{ id: `permission:${review.id}`, permissionId: review.id, status: "needs_input" }],
    });
    commit(() => store.permissions.reply({ requestId: review.id, status: "approved" }));
    expect(await read(reader)).toMatchObject({ reminders: [] });

    const executing = commit(() => store.runs.createRun({ sessionId: "public-a" }));
    await read(reader);
    commit(() => store.runs.updateRun(executing.id, { status: "running" }));
    const running = await read(reader);
    const queued = commit(() => store.runs.createRun({ sessionId: "public-a" }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running", runId: executing.id }] });
    commit(() => store.runs.updateRun(queued.id, { status: "interrupted" }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running", runId: executing.id, activitySeq: running.sessions[0].activitySeq }] });
    const duringRun = await open(grant.token);
    expect(await read(duringRun)).toMatchObject({ sessions: [{ executionState: "running", runId: executing.id }] });
    await duringRun.cancel();
    commit(() => store.runs.updateRun(executing.id, { status: "completed" }));
    expect(await read(reader)).toMatchObject({
      sessions: [{ executionState: "completed", runId: executing.id }],
      reminders: [{ id: `run:${executing.id}:completed`, sessionId: "public-a", status: "completed" }],
    });

    const scheduled = commit(() => store.runs.createRun({ sessionId: "public-a", metadata: { scheduledRunId: "schedule" } }));
    await read(reader);
    commit(() => store.runs.updateRun(scheduled.id, { status: "running" }));
    expect(await read(reader)).toMatchObject({ sessions: [{ scheduled: true, runId: scheduled.id }] });
    commit(() => store.runs.updateRun(scheduled.id, { status: "completed" }));
    expect(await read(reader)).toMatchObject({ reminders: [] });

    const goal = commit(() => store.goals.createGoal({ sessionId: "public-a", objective: "private goal text", maxAutoTurns: 2 }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running" }] });
    const run = commit(() => store.runs.createRun({ sessionId: "public-a", metadata: { goalId: goal.id } }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running", runId: run.id }] });
    commit(() => store.runs.updateRun(run.id, { status: "running" }));
    await read(reader);
    commit(() => store.runs.updateRun(run.id, { status: "completed" }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "running", runId: run.id }] });
    const question = commit(() => store.goals.updateGoal(goal.id, { expectedRevision: goal.revision,
      status: "waiting_user", wait: { kind: "user", questionId: "q1", question: "private question" } }));
    const attention = await read(reader);
    expect(attention).toMatchObject({
      sessions: [{ executionState: "needs_input", attentionId: `goal:${goal.id}:question:q1` }],
      reminders: [{ id: `goal:${goal.id}:question:q1`, status: "needs_input" }],
    });
    commit(() => store.runs.updateRun(run.id, { metadata: { goalSettled: true } }));
    expect(await read(reader)).toMatchObject({ sessions: [{ executionState: "needs_input", attentionId: `goal:${goal.id}:question:q1`, activitySeq: attention.cursor }] });
    expect(JSON.stringify(attention)).not.toMatch(/private question|private goal text/);
    await reader.cancel();

    const privateRun = commit(() => store.runs.createRun({ sessionId: "secret-b" }));
    commit(() => store.runs.updateRun(privateRun.id, { status: "running" }));
    commit(() => store.runs.updateRun(privateRun.id, { status: "completed" }));
    const replay = await open(grant.token, `${running.libraryID}:${running.cursor}`);
    const page = await read(replay);
    expect(page).toMatchObject({ delivery: "catchup", sessions: [], reminders: [
      { id: `run:${executing.id}:completed`, sessionId: "public-a", status: "completed" },
      { id: `goal:${goal.id}:question:q1`, sessionId: "public-a", status: "needs_input" },
    ] });
    expect(JSON.stringify(page)).not.toMatch(/secret-b|private goal text|private question/);
    expect(await read(replay)).toMatchObject({ delivery: "baseline", reminders: [], sessions: [{ executionState: "needs_input" }] });
    await replay.cancel();

    const deletion = await open(grant.token);
    const recovered = await read(deletion);
    expect(recovered).toMatchObject({ delivery: "baseline", sessions: [{ executionState: "needs_input", activitySeq: attention.cursor }] });
    const failGoalRound = (revision: number, runId: string) => commit(() => store.goals.updateGoal(goal.id, {
      expectedRevision: revision, status: "paused", wait: null, stopReason: { code: "run_error", at: Date.now(), runId },
    }));
    const firstFailure = failGoalRound(question.revision, run.id);
    const firstNotice = (await read(deletion)).reminders[0];
    const resumedGoal = commit(() => store.goals.updateGoal(goal.id, {
      expectedRevision: firstFailure.revision, status: "active", stopReason: null,
    }));
    await read(deletion);
    const nextRound = commit(() => store.runs.createRun({ sessionId: "public-a", metadata: { goalId: goal.id } }));
    await read(deletion);
    const secondFailure = failGoalRound(resumedGoal.revision, nextRound.id);
    const secondNotice = (await read(deletion)).reminders[0];
    expect(firstNotice).toMatchObject({ status: "failed" });
    expect(secondNotice).toMatchObject({ status: "failed" });
    expect(secondNotice.id).not.toBe(firstNotice.id);

    commit(() => store.goals.updateGoal(goal.id, { expectedRevision: secondFailure.revision, status: "completed", wait: null }));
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

it("replays results from both daemons when the same library is rolled back between connections", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-activity-restarts-"));
  const storePath = join(root, "sessions.db");
  const backup = join(root, "backup.db");
  const token = "test-instance";
  let server: VykorHttpServer | undefined;
  const openDaemon = async () => {
    const next = new VykorHttpServer({
      storePath, token, logger: () => {},
      settings: { model: "test", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" } },
    });
    server = next;
    await next.application.ready();
    return next;
  };
  const activity = async (daemon: VykorHttpServer, projectId: string, resume?: string) => {
    const headers = { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json" };
    const { token: scopeToken } = await (await daemon.app.request("/session-access", {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${token}` },
      body: JSON.stringify({ projectIds: [projectId] }),
    })).json();
    const response = await daemon.app.request("/session-sidebar/activity", { headers: {
      ...headers, authorization: `Bearer ${scopeToken}`, ...(resume && { "Last-Event-ID": resume }),
    } });
    expect(response.status).toBe(200);
    return response.body!.pipeThrough(new TextDecoderStream()).getReader();
  };
  const complete = (daemon: VykorHttpServer, id: string) => {
    daemon.store.runs.createRun({ sessionId: "visible", id });
    daemon.store.runs.updateRun(id, { status: "running" });
    daemon.store.runs.updateRun(id, { status: "completed" });
  };
  try {
    const first = await openDaemon();
    const project = await first.application.projects.inspect(root);
    first.store.sessions.create({ id: "visible", cwd: root, projectId: project.id, model: "test" });
    const library = first.store.libraryId;
    await first.store.backupDatabase(backup);
    first.store.transaction(() => {
      for (let i = 0; i < 1100; i++) first.store.conversations.appendEvent({ type: "scheduled.task.deleted", payload: { taskId: "gap" } });
    });
    const original = await activity(first, project.id);
    const { value: baseline } = await original.read();
    const resume = baseline!.split("\n").find(line => line.startsWith("id: "))!.slice(4);
    expect(resume).toBe(`${library}:${first.application.events.checkpoint()}`);
    await original.cancel();
    await first.close();

    // Replace the contents of the closed test database without changing its file identity.
    writeFileSync(storePath, readFileSync(backup));
    const intermediate = await openDaemon();
    expect(intermediate.store.libraryId).toBe(library);
    complete(intermediate, "before-second-restart");
    intermediate.store.transaction(() => {
      for (let i = 0; i < 130; i++) intermediate.store.conversations.appendEvent({ type: "scheduled.task.deleted", payload: { taskId: "gap" } });
    });
    await intermediate.close();

    const final = await openDaemon();
    complete(final, "after-second-restart");
    const replay = await activity(final, project.id, resume);
    const { value: page } = await replay.read();
    const checkpoint = page!.split("\n").find(line => line.startsWith("id: "))!.slice(4);
    const firstPage = JSON.parse(page!.split("\n").find(line => line.startsWith("data: "))!.slice(6));
    expect(firstPage).toMatchObject({ delivery: "catchup", reminders: [{ id: "run:before-second-restart:completed" }] });
    await replay.cancel();

    const resumed = await activity(final, project.id, checkpoint);
    const remaining: string[] = [];
    for (;;) {
      const { value } = await resumed.read();
      const update = JSON.parse(value!.split("\n").find(line => line.startsWith("data: "))!.slice(6));
      if (update.delivery === "baseline") break;
      remaining.push(...update.reminders.map((item: { id: string }) => item.id));
    }
    await resumed.cancel();
    expect(remaining).toEqual(["run:after-second-restart:completed"]);
  } finally {
    await server?.close();
    rmSync(root, { force: true, recursive: true });
  }
}, 20_000);
