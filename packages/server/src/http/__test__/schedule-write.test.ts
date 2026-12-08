import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";

import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

it("reconciles one scheduled task creation through concurrent requests, restart and deletion", async () => {
  const root = mkdtempSync(join(tmpdir(), "vk-schedule-create-receipt-"));
  const token = "schedule-create-management";
  const options = { storePath: join(root, "store.db"), token, logger: () => {} };
  let server = new VykorHttpServer(options);
  let url = "";
  const request = (path: string, method = "GET", body?: object) => fetch(url + path, {
    method, headers: { authorization: "Bearer " + token, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const receiptPath = "/schedules/task-requests/create-original";
  const submit = (input: object) => request(receiptPath, "POST", input);
  try {
    url = (await server.listen()).url;
    const libraryID = server.store.libraryId;
    const input = { libraryID, name: "Fixture", prompt: "Run report",
      recurrence: "FREQ=DAILY", recurrenceFormat: "rrule", timezone: "UTC", status: "paused", destination: "standalone" };
    const result = () => request(`${receiptPath}?libraryID=${encodeURIComponent(libraryID)}`);
    const empty = await result();
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ status: "not_received" });
    expect((await submit({ ...input, libraryID: undefined })).status).toBe(400);
    expect((await request("/schedules/task-requests/%20", "POST", input)).status).toBe(400);
    expect((await submit({ ...input, recurrence: "invalid recurrence" })).status).toBe(400);
    expect((await submit({ ...input, libraryID: "wrong-library" })).status).toBe(409);
    const responses = await Promise.all([submit(input), submit(input)]);
    expect(responses.map(response => response.status)).toEqual([201, 201]);
    const [first, second] = await Promise.all(responses.map(response => response.json()));
    expect(second).toEqual(first);
    expect(server.store.schedules.listTasks()).toHaveLength(1);
    expect((await submit({ ...input, prompt: "New report" })).status).toBe(409);

    await server.close();
    server = new VykorHttpServer(options);
    url = (await server.listen()).url;
    expect((await request(`${receiptPath}?libraryID=wrong-library`)).status).toBe(409);
    expect(await (await result()).json()).toEqual({ status: "accepted", task: first.task });
    expect((await request(`/schedules/tasks/${first.task.id}`, "DELETE")).status).toBe(200);
    expect(await (await result()).json()).toEqual({ status: "accepted" });
    expect((await submit(input)).status).toBe(409);
    expect((await request("/schedules/tasks", "POST", { ...input, libraryID: undefined, id: first.task.id })).status).toBe(409);
    expect(server.store.schedules.listTasks()).toHaveLength(0);

    const timers = server.application.schedules as unknown as { install(): void };
    const install = vi.spyOn(timers, "install").mockImplementationOnce(() => { throw new Error("fixture timer failure"); });
    try {
      const dispatch = await request("/schedules/task-requests/create-with-lost-result", "POST", input);
      expect(dispatch.status).toBe(500);
      const receipt = await request(`/schedules/task-requests/create-with-lost-result?libraryID=${encodeURIComponent(libraryID)}`);
      const [task] = server.store.schedules.listTasks();
      expect(task).toBeDefined();
      expect(await receipt.json()).toEqual({ status: "accepted", task });
    } finally { install.mockRestore(); }
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("scopes scheduled targets and history before limiting a fixed-project Desktop response", async () => {
  const root = mkdtempSync(join(tmpdir(), "vk-schedule-project-scope-"));
  const token = "restricted-schedule-management";
  const origin = "vykor-desktop://app";
  let permission: "ask" | "plan" | "full_access" = "ask";
  const server = new VykorHttpServer({
    storePath: join(root, "store.db"), token, logger: () => {},
    getSettingsForCwd: async () => ({ apiFormat: "openai", model: "fixture", maxTurns: 1, permission: { mode: permission } }),
  });
  const signal = AbortSignal.timeout(15_000);
  try {
    const cwd = join(root, "own");
    const other = join(root, "foreign");
    mkdirSync(cwd);
    mkdirSync(other);
    const project = await server.application.projects.inspect(cwd);
    const foreign = await server.application.projects.inspect(other);
    const ownSession = server.store.sessions.create({ cwd, projectId: project.id, model: "fixture" });
    const foreignSession = server.store.sessions.create({ cwd: other, projectId: foreign.id, model: "fixture" });
    const { url } = await server.listen();
    const request = (path: string, options: { method?: string; body?: object; headers?: Record<string, string> } = {}) =>
      fetch(url + path, {
        method: options.method, signal,
        headers: {
          [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
          authorization: "Bearer " + token,
          ...options.headers,
          ...(options.body && { "content-type": "application/json" }),
        },
        ...(options.body && { body: JSON.stringify(options.body) }),
      });
    const desktop = await openDesktopDocument(url, token, origin, [project.id]);
    const scoped = (path: string, method = "GET", body?: object) => request(path, { headers: desktop.headers, method, body });
    const task = {
      name: "Fixture", prompt: "Generate a report", recurrence: "FREQ=DAILY", recurrenceFormat: "rrule",
      timezone: "UTC", status: "paused", destination: "standalone",
    };
    const create = (id: string, paths: string[]) =>
      request("/schedules/tasks", { method: "POST", body: { ...task, id, projectPaths: paths } });
    expect((await create("visible", [cwd])).status).toBe(201);
    expect((await create("hidden", [other])).status).toBe(201);
    expect((await create("unassigned", [])).status).toBe(201);
    const history = server.store.schedules;
    history.createRun({ id: "own-run", taskId: "visible", cause: "manual", scheduledFor: 1 });
    history.linkRunSession("own-run", ownSession.id);
    history.updateRun("own-run", { status: "succeeded", unread: true, summary: "authorized summary" });
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    try {
      history.createRun({ id: "foreign-history", taskId: "visible", cause: "manual", scheduledFor: 2 });
      history.linkRunSession("foreign-history", foreignSession.id);
      history.updateRun("foreign-history", { status: "succeeded", unread: true, summary: "private summary" });
      history.createRun({ id: "unknown-history", taskId: "visible", cause: "manual", scheduledFor: 3 });
      history.updateRun("unknown-history", { status: "failed", unread: true, error: "private error" });
    } finally { later.mockRestore(); }
    expect(await (await scoped("/schedules/tasks")).json()).toMatchObject({ tasks: [{ id: "visible" }] });
    expect(await (await scoped("/schedules/status")).json()).toMatchObject({ tasks: 1, unread: 1 });
    expect(await (await scoped("/schedules/runs?limit=1")).json()).toMatchObject({
      runs: [{ id: "own-run", summary: "authorized summary" }],
    });
    expect(await (await request("/schedules/runs")).json()).toMatchObject({
      runs: expect.arrayContaining([expect.objectContaining({ id: "foreign-history" })]),
    });
    for (const body of [
      { projectPaths: [] },
      { projectPaths: [cwd, other] },
      { projectPaths: [cwd], destination: "chat", sessionId: foreignSession.id },
      { projectPaths: [cwd], createdFromSessionId: foreignSession.id },
    ]) expect((await scoped("/schedules/tasks", "POST", { ...task, ...body })).status).toBe(403);
    expect((await scoped("/schedules/tasks/visible", "PATCH", {
      expectedUpdatedAt: history.getTask("visible")!.updatedAt, projectPaths: [other],
    })).status).toBe(403);
    expect((await scoped("/schedules/tasks/hidden", "PATCH", {
      expectedUpdatedAt: history.getTask("hidden")!.updatedAt, projectPaths: [cwd],
    })).status).toBe(404);
    expect((await scoped("/schedules/tasks/visible", "DELETE")).status).toBe(403);
    expect((await scoped("/schedules/runs/foreign-history/read", "PATCH", { unread: false })).status).toBe(404);
    expect(history.getRun("foreign-history")?.unread).toBe(true);
    const created = await scoped("/schedules/tasks", "POST", { ...task, id: "new-visible", projectPaths: [cwd] });
    expect(created.status).toBe(201);
    const { task: createdTask } = await created.json() as { task: { updatedAt: number } };
    expect((await scoped("/schedules/tasks/new-visible", "PATCH", {
      expectedUpdatedAt: createdTask.updatedAt, name: "Allowed edit",
    })).status).toBe(200);
    expect((await scoped("/schedules/tasks/new-visible", "DELETE")).status).toBe(200);

    const stream = await scoped("/schedules/activity");
    expect(stream.status).toBe(200);
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      const baseline = String((await reader.read()).value);
      expect(baseline).toContain("own-run");
      expect(baseline).not.toMatch(/foreign-history|unknown-history|private summary/);
      expect((await request("/schedules/runs/foreign-history/read", { method: "PATCH", body: { unread: false } })).status).toBe(200);
      expect((await scoped("/schedules/runs/own-run/read", "PATCH", { unread: false })).status).toBe(200);
      let update = "";
      while (!update.includes("data:")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Scheduled activity stream ended before the authorized update");
        update += chunk.value;
      }
      expect(update).toContain("own-run");
      expect(update).not.toContain("foreign-history");
    } finally { await reader.cancel(); }

    const libraryID = (await (await scoped("/session-sidebar/library")).json() as { id: string }).id;
    const receiptRequest = { ...task, libraryID, projectPaths: [cwd] };
    const receiptPath = "/schedules/task-requests/scoped-create-receipt";
    const acceptedCreate = await scoped(receiptPath, "POST", receiptRequest);
    expect(acceptedCreate.status).toBe(201);
    const { task: acceptedTask } = await acceptedCreate.json();
    const receiptQuery = receiptPath + "?libraryID=" + libraryID;
    expect(await (await scoped(receiptQuery)).json()).toMatchObject({ status: "accepted", task: { id: acceptedTask.id } });
    expect((await request(`/schedules/tasks/${acceptedTask.id}`, { method: "PATCH", body: { projectPaths: [other], expectedUpdatedAt: acceptedTask.updatedAt } })).status).toBe(200);
    expect((await scoped(receiptQuery)).status).toBe(404);
    expect((await scoped(receiptPath, "POST", receiptRequest)).status).toBe(404);

    const run = { libraryID, requestId: "fixed-window-request" };
    expect((await scoped("/schedules/tasks/hidden/run", "POST", run)).status).toBe(404);
    const submitted = await scoped("/schedules/tasks/visible/run", "POST", run);
    expect(submitted.status).toBe(202);
    const receipt = await submitted.json();
    expect(receipt).toEqual({ status: "accepted", runId: expect.any(String) });
    expect(await (await scoped("/schedules/tasks/visible/run-requests/fixed-window-request?libraryID=" + libraryID)).json()).toEqual(receipt);
    expect((await scoped("/schedules/tasks/hidden/run-requests/fixed-window-request?libraryID=" + libraryID)).status).toBe(404);

    const worktree = { ...task, id: "own-worktree", projectPaths: [cwd], executionMode: "worktree" };
    expect((await scoped("/schedules/tasks", "POST", worktree)).status).toBe(201);
    const failed = await scoped("/schedules/tasks/own-worktree/run", "POST", { libraryID, requestId: "worktree-setup" });
    expect(failed.status).toBe(202);
    const { runId: failedRunId } = await failed.json() as { runId: string };
    // The actual executor fails while setting up this non-Git directory, before a session exists.
    await vi.waitFor(() => expect(history.getRun(failedRunId)?.status).toBe("needs_attention"));
    expect(history.getRunTarget(failedRunId)).toEqual({ projectIds: [project.id] });
    expect(await (await scoped("/schedules/runs?taskId=own-worktree")).json()).toMatchObject({
      runs: [{ id: failedRunId, status: "needs_attention" }],
    });
    history.createRun({ id: "internal-worktree", taskId: "own-worktree", cause: "scheduled", scheduledFor: 4 });
    history.linkRunSession("internal-worktree", foreignSession.id);
    history.updateRun("internal-worktree", {
      originalTarget: { projectIds: [project.id] }, status: "succeeded", unread: true,
      runId: "internal-run-id", summary: "owned worktree result",
    });
    history.updateRun("internal-worktree", { originalTarget: { projectIds: [foreign.id] } });
    const updated = await scoped("/schedules/runs/internal-worktree/read", "PATCH", { unread: false });
    expect(updated.status).toBe(200);
    const { run: publicRun } = await updated.json() as { run: Record<string, unknown> };
    expect(publicRun).toMatchObject({ id: "internal-worktree", summary: "owned worktree result", unread: false });
    expect(publicRun).not.toHaveProperty("sessionId");
    expect(publicRun).not.toHaveProperty("runId");

    execFileSync("git", ["init", "--quiet", cwd]);
    execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "--quiet", "-m", "fixture"]);
    const dispatched = await scoped("/schedules/tasks/own-worktree/run", "POST", { libraryID, requestId: "actual-worktree" });
    expect(dispatched.status).toBe(202);
    const { runId: worktreeRunId } = await dispatched.json() as { runId: string };
    // This exercise creates and runs a real Git worktree, which can take more than five seconds on Windows.
    await vi.waitFor(() => expect(history.getRun(worktreeRunId)?.finishedAt).toEqual(expect.any(Number)), { timeout: 15_000 });
    const worktreeSessionId = history.getRun(worktreeRunId)?.sessionId;
    expect(worktreeSessionId).toEqual(expect.any(String));
    expect(server.store.sessions.get(worktreeSessionId!)?.projectId).not.toBe(project.id);
    expect(history.getRunTarget(worktreeRunId)).toEqual({ projectIds: [project.id] });
    expect(await (await scoped("/schedules/runs?taskId=own-worktree")).json()).toMatchObject({
      runs: expect.arrayContaining([expect.objectContaining({ id: worktreeRunId })]),
    });
    expect((await request(`/sessions/${worktreeSessionId}/hard`, { method: "DELETE" })).status).toBe(200);
    expect(history.getRun(worktreeRunId)?.sessionId).toBeUndefined();
    expect(await (await scoped("/schedules/runs?taskId=own-worktree")).json()).toMatchObject({
      runs: expect.arrayContaining([expect.objectContaining({ id: worktreeRunId })]),
    });
    expect((await scoped("/schedules/tasks/own-worktree", "DELETE")).status).toBe(200);

    const fullAccess = { ...task, id: "own-full-access", projectPaths: [cwd], permissionProfile: { mode: "full_access" } };
    expect((await scoped("/schedules/tasks", "POST", fullAccess)).status).toBe(403);
    permission = "full_access";
    expect((await scoped("/schedules/tasks", "POST", fullAccess)).status).toBe(201);
    permission = "plan";
    const runRequest = { libraryID, requestId: "denied-by-current-policy" };
    expect((await scoped("/schedules/tasks/own-full-access/run", "POST", runRequest)).status).toBe(403);
    expect(await (await scoped(`/schedules/tasks/own-full-access/run-requests/${runRequest.requestId}?libraryID=${libraryID}`)).json())
      .toEqual({ status: "not_received" });
    expect((await scoped("/schedules/tasks", "POST", { ...task, id: "own-execute", projectPaths: [cwd] })).status).toBe(201);
    expect((await scoped("/schedules/tasks", "POST", {
      ...task, id: "own-read-only", projectPaths: [cwd], permissionProfile: { mode: "read_only" },
    })).status).toBe(201);
    expect((await scoped("/schedules/tasks/own-full-access", "PATCH", {
      expectedUpdatedAt: history.getTask("own-full-access")!.updatedAt, status: "paused",
    })).status).toBe(200);
    expect((await scoped("/schedules/tasks/own-full-access", "DELETE")).status).toBe(200);
    expect((await request("/schedules/tasks", { method: "POST", body: fullAccess })).status).toBe(201);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 25_000);

it("streams schedule state to two authorized windows and closes a revoked window independently", async () => {
  const root = mkdtempSync(join(tmpdir(), "vk-schedule-activity-"));
  const instanceToken = "schedule-activity-management";
  const origin = "vykor-desktop://app";
  const server = new VykorHttpServer({ storePath: join(root, "store.db"), token: instanceToken, logger: () => {} });
  const signal = AbortSignal.timeout(15_000);
  try {
    const { url } = await server.listen();
    const request = (path: string, method: string, token: string, body?: object, headers?: Record<string, string>) =>
      fetch(url + path, {
        method, signal,
        headers: {
          [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
          authorization: "Bearer " + token,
          ...headers,
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
    const ordinary = await (await request("/session-access", "POST", instanceToken, { origin })).json() as { token: string };
    const [first, second] = await Promise.all([
      openDesktopDocument(url, instanceToken, origin), openDesktopDocument(url, instanceToken, origin),
    ]);
    expect((await request("/schedules/activity", "GET", ordinary.token, undefined, { origin })).status).toBe(403);
    const listen = async (headers: Record<string, string>) => {
      const response = await request("/schedules/activity", "GET", instanceToken, undefined, headers);
      expect(response.status).toBe(200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let queued = "";
      return async () => {
        for (;;) {
          const end = queued.indexOf("\n\n");
          if (end >= 0) {
            const frame = queued.slice(0, end);
            queued = queued.slice(end + 2);
            const data = frame.split("\n").find(line => line.startsWith("data: "));
            if (data !== undefined) return JSON.parse(data.slice(6));
          } else {
            const result = await reader.read();
            if (result.done) return;
            queued += result.value;
          }
        }
      };
    };
    const [nextFirst, nextSecond] = await Promise.all([listen(first.headers), listen(second.headers)]);
    const baseline = await nextFirst();
    expect(baseline).toMatchObject({ delivery: "baseline", cursor: expect.any(Number), runs: [] });
    expect(await nextSecond()).toMatchObject({ delivery: "baseline", libraryID: baseline.libraryID, runs: [] });
    const create = await request("/schedules/tasks", "POST", instanceToken, {
      id: "report", name: "Report", prompt: "Generate a report", recurrence: "FREQ=DAILY",
      recurrenceFormat: "rrule", timezone: "UTC", status: "paused", destination: "standalone",
    }, second.headers);
    expect(create.status).toBe(201);
    const trigger = await request("/schedules/tasks/report/run", "POST", instanceToken, {
      libraryID: baseline.libraryID, requestId: "window-one-run",
    }, first.headers);
    expect(trigger.status).toBe(202);
    const { runId } = await trigger.json() as { runId: string };
    for (const next of [nextFirst, nextSecond]) {
      expect(await next()).toMatchObject({
        delivery: "live", libraryID: baseline.libraryID, eventType: "scheduled.run.created",
        runs: [expect.objectContaining({ id: runId, taskId: "report" })],
      });
    }
    expect((await request("/session-access/" + first.id, "DELETE", instanceToken)).status).toBe(204);
    while (await nextFirst()) { /* drain any frames sent before the revocation */ }
    expect((await request("/schedules/status", "GET", instanceToken, undefined, second.headers)).status).toBe(200);
    const recovered = await request(
      "/schedules/tasks/report/run-requests/window-one-run?libraryID=" + baseline.libraryID, "GET",
      instanceToken, undefined, second.headers,
    );
    expect(await recovered.json()).toMatchObject({ status: "accepted", runId });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reconciles the original manual request after a lost response and daemon restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "vk-schedule-receipt-"));
  const storePath = join(root, "store.db");
  const token = "schedule-write-management";
  let server: VykorHttpServer | undefined;

  async function connect(path = storePath) {
    server = new VykorHttpServer({ storePath: path, token, logger: () => {} });
    const { url } = await server.listen();
    const call = (route: string, method = "GET", body?: object) => fetch(`${url}${route}`, {
      method,
      headers: {
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        authorization: `Bearer ${token}`,
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const { id: libraryID } = await (await call("/session-sidebar/library")).json() as { id: string };
    return { call, libraryID };
  }

  const input = {
    name: "Reports", prompt: "Generate a report", recurrence: "FREQ=DAILY", recurrenceFormat: "rrule",
    timezone: "UTC", status: "paused", destination: "standalone",
  };

  try {
    const first = await connect();
    const create = await first.call("/schedules/tasks", "POST", { ...input, id: "reports" });
    expect(create.status).toBe(201);
    const { task } = await create.json() as { task: { updatedAt: number } };
    const now = vi.spyOn(Date, "now").mockReturnValue(task.updatedAt);
    try {
      const edits = await Promise.all(["Handoff", "Report"].map(name =>
        first.call("/schedules/tasks/reports", "PATCH", { name, expectedUpdatedAt: task.updatedAt })));
      expect(edits.map(response => response.status).sort()).toEqual([200, 409]);
    } finally { now.mockRestore(); }

    const taskPath = "/schedules/tasks/reports";
    const body = { requestId: "manual-from-window-two", libraryID: first.libraryID };
    const lookup = `${taskPath}/run-requests/${body.requestId}?libraryID=${body.libraryID}`;
    expect(await (await first.call(lookup)).json()).toEqual({ status: "not_received" });
    await expect((async () => {
      const response = await first.call(`${taskPath}/run`, "POST", body);
      expect(response.status).toBe(202);
      await response.body?.cancel();
      throw new TypeError("response lost");
    })()).rejects.toThrow("response lost");
    const recorded = await (await first.call(lookup)).json() as { status: string; runId: string };
    expect(recorded).toMatchObject({ status: "accepted", runId: expect.any(String) });

    await server!.close();
    const reconnected = await connect();
    expect(reconnected.libraryID).toBe(first.libraryID);
    for (const response of [await reconnected.call(lookup), await reconnected.call(`${taskPath}/run`, "POST", body)]) {
      expect(await response.json()).toMatchObject({ status: "accepted", runId: recorded.runId });
    }
    expect((await reconnected.call("/schedules/tasks", "POST", { ...input, id: "other-task" })).status).toBe(201);
    expect((await reconnected.call("/schedules/tasks/other-task/run", "POST", body)).status).toBe(409);
    const runs = await (await reconnected.call("/schedules/runs?taskId=reports")).json() as { runs: unknown[] };
    expect(runs.runs).toEqual([expect.objectContaining({ id: recorded.runId, cause: "manual" })]);
    expect((await reconnected.call(taskPath, "DELETE")).status).toBe(200);
    expect((await reconnected.call("/schedules/tasks", "POST", { ...input, id: "reports" })).status).toBe(201);
    expect(await (await reconnected.call(`${taskPath}/run`, "POST", body)).json()).toEqual({ status: "accepted", runId: recorded.runId });

    await server!.close();
    const other = await connect(join(root, "other.db"));
    expect(other.libraryID).not.toBe(first.libraryID);
    expect((await other.call(lookup)).status).toBe(409);
    expect((await other.call(`${taskPath}/run`, "POST", body)).status).toBe(409);
  } finally {
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
