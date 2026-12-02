import { expect, it } from "vitest";
import {
  CURRENT_PROTOCOL_VERSION, VykorApiError, VykorClient,
  type ScheduledRunRecord, type ScheduledTaskRecord, type ScheduledTaskStatusSummary,
} from "../../../index.js";

it("keeps activity updates on the original library and applies only newer live events", async () => {
  const updates = [
    { libraryID: "schedule-library", cursor: 4, delivery: "baseline", runs: [] },
    { libraryID: "schedule-library", cursor: 4, delivery: "live", runs: [] },
    { libraryID: "schedule-library", cursor: 5, delivery: "live", runs: [] },
    { libraryID: "replacement-library", cursor: 6, delivery: "baseline", runs: [] },
  ];
  const client = new VykorClient({ baseUrl: "http://daemon.test", token: "fixture-token", fetch: async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    if (path === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
    });
    expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
    if (path === "/session-sidebar/library") return Response.json({ id: "schedule-library" });
    expect(path).toBe("/schedules/activity");
    return new Response(updates.map(update => `data: ${JSON.stringify(update)}\n\n`).join(""));
  } });
  const activity = client.schedule.activity()[Symbol.asyncIterator]();
  try {
    expect(await activity.next()).toMatchObject({ value: updates[0] });
    expect(await activity.next()).toMatchObject({ value: updates[2] });
    await expect(activity.next()).rejects.toMatchObject({ status: 409 });
  } finally {
    await activity.return?.();
  }
});

it("reads schedule counts, tasks and runs with the configured credential and filters", async () => {
  const requests: string[] = [];
  const status: ScheduledTaskStatusSummary = {
    running: true, tasks: 1, active: 0, paused: 1, executing: 0, unread: 0,
  };
  const task: ScheduledTaskRecord = {
    id: "task/with space", name: "review", prompt: "Review changes",
    recurrence: "2099-01-01T00:00:00Z", recurrenceFormat: "once", timezone: "UTC",
    status: "paused", destination: "standalone", projectPaths: [], executionMode: "local",
    skillNames: [], pluginNames: [], permissionProfile: { mode: "workspace_write" },
    overlapPolicy: "skip", missedRunPolicy: "skip", createdBy: "user", runCount: 1,
    createdAt: 1, updatedAt: 2,
  };
  const run: ScheduledRunRecord = {
    id: "run-1", taskId: task.id, cause: "manual", status: "succeeded",
    scheduledFor: 1, unread: false, createdAt: 1, updatedAt: 2,
  };
  const signal = new AbortController().signal;
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "fixture-token",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      expect(request.method).toBe("GET");
      expect(init?.signal).toBe(signal);
      expect(request.body).toBeNull();
      requests.push(pathname);
      if (pathname === "/schedules/status") return Response.json(status);
      if (pathname === "/schedules/tasks") {
        expect(Object.fromEntries(searchParams)).toEqual({ status: "paused" });
        return Response.json({ tasks: [task] });
      }
      expect(Object.fromEntries(searchParams)).toEqual({ taskId: task.id, unread: "false", limit: "10" });
      return Response.json({ runs: [run] });
    },
  });

  await expect(client.schedule.getStatus({ signal })).resolves.toEqual(status);
  await expect(client.schedule.list({ status: "paused" }, { signal })).resolves.toEqual([task]);
  await expect(client.schedule.listRuns({ taskId: task.id, unread: false, limit: 10 }, { signal })).resolves.toEqual([run]);
  expect(requests).toEqual(["/schedules/status", "/schedules/tasks", "/schedules/runs"]);
});

it("surfaces the daemon permission error without another request", async () => {
  const requests: string[] = [];
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url) => {
      const { pathname, search } = new URL(String(url));
      requests.push(pathname + search);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    },
  });

  const result = client.schedule.listRuns();
  await expect(result).rejects.toBeInstanceOf(VykorApiError);
  await expect(result).rejects.toMatchObject({ status: 401 });
  expect(requests).toEqual(["/capabilities", "/schedules/runs"]);
});

it("keeps the original task and library when checking an immediate run after a lost reply", async () => {
  const requests: string[] = [];
  let currentLibrary = "library-original";
  let requestId: string | undefined;
  const signal = new AbortController().signal;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/capabilities") {
      return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
    }
    requests.push(`${request.method} ${pathname}`);
    expect(init?.signal).toBe(signal);
    expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
    if (pathname === "/session-sidebar/library") return Response.json({ id: currentLibrary });
    if (request.method === "POST") {
      const body = await request.json();
      expect(body).toEqual({ libraryID: "library-original", requestId: expect.any(String) });
      requestId = body.requestId;
      throw new TypeError("fetch failed");
    }
    expect(searchParams.get("libraryID")).toBe("library-original");
    expect(pathname.endsWith(`/${requestId}`)).toBe(true);
    if (searchParams.get("libraryID") !== currentLibrary) {
      return Response.json({ code: "schedule_library_changed", error: "Schedule library has changed" }, { status: 409 });
    }
    return Response.json({ status: "accepted", runId: "run-1" });
  };
  const clientOptions = { baseUrl: "http://daemon.test", token: "fixture-token", fetch };
  const client = new VykorClient(clientOptions);

  const prepared = await client.schedule.prepareRun({ taskId: "task/with space" }, { signal });
  const recovered = JSON.parse(JSON.stringify(prepared)) as typeof prepared;
  await expect(client.schedule.trigger(prepared, { signal })).rejects.toThrow("fetch failed");
  await expect(client.schedule.reconcileRun({ ...recovered, taskId: "different task" }, { signal })).rejects.toThrow();
  const reconnected = new VykorClient(clientOptions);
  await expect(reconnected.schedule.reconcileRun(recovered, { signal })).resolves.toEqual({ status: "accepted", runId: "run-1" });
  currentLibrary = "library-replacement";
  await expect(reconnected.schedule.reconcileRun(recovered, { signal })).rejects.toMatchObject({
    status: 409, body: { code: "schedule_library_changed" },
  });
  expect(requests).toEqual([
    "GET /session-sidebar/library",
    "POST /schedules/tasks/task%2Fwith%20space/run",
    `GET /schedules/tasks/task%2Fwith%20space/run-requests/${requestId}`,
    `GET /schedules/tasks/task%2Fwith%20space/run-requests/${requestId}`,
  ]);
});

it("reconciles a lost creation reply by reading the original request on the original library", async () => {
  const input = {
    name: "Daily review", prompt: "Review changes", recurrence: "2099-01-01T00:00:00Z",
    recurrenceFormat: "once", timezone: "UTC", destination: "standalone",
  } as const;
  const task = { ...input, id: "created-task" };
  const creation = { libraryID: "original-library", requestId: "original-request" };
  const signal = new AbortController().signal;
  const writes: unknown[] = [];
  let libraryID = creation.libraryID;
  const options = {
    baseUrl: "http://daemon.test", token: "fixture-token",
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(url, init);
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/capabilities") return Response.json({
        serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
      });
      expect(init?.signal).toBe(signal);
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      expect(pathname).toBe("/schedules/task-requests/original-request");
      if (request.method === "POST") {
        writes.push(await request.json());
        throw new TypeError("lost creation response");
      }
      expect(request.method).toBe("GET");
      expect(searchParams.get("libraryID")).toBe(creation.libraryID);
      return libraryID === creation.libraryID
        ? Response.json({ status: "accepted", task })
        : Response.json({ code: "schedule_library_changed", error: "Schedule library has changed" }, { status: 409 });
    },
  };
  await expect(new VykorClient(options).schedule.create(input, { signal, creation })).rejects.toThrow("lost creation response");
  const reconnected = new VykorClient(options).schedule;
  await expect(reconnected.reconcileCreate(creation, { signal })).resolves.toEqual({ status: "accepted", task });
  libraryID = "replacement-library";
  await expect(reconnected.reconcileCreate(creation, { signal })).rejects.toMatchObject({ status: 409 });
  expect(writes).toEqual([{ ...input, libraryID: creation.libraryID }]);
});

it("distinguishes an accepted creation with a removed task from an unreceived or invalid response", async () => {
  const responses = [{ status: "accepted" }, { status: "not_received" }, { status: "pending" }];
  const schedule = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (url) => {
    if (new URL(String(url)).pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
    });
    return Response.json(responses.shift());
  } }).schedule;
  const creation = { libraryID: "library", requestId: "request" };
  await expect(schedule.reconcileCreate(creation)).resolves.toEqual({ status: "accepted" });
  await expect(schedule.reconcileCreate(creation)).resolves.toEqual({ status: "not_received" });
  await expect(schedule.reconcileCreate(creation)).rejects.toThrow("Invalid scheduled task creation receipt");
});

it("writes the current task and unread endpoints once with explicit inputs", async () => {
  const calls: unknown[] = [];
  const signal = new AbortController().signal;
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      expect(init?.signal).toBe(signal);
      calls.push([request.method, pathname, request.body ? await request.json() : undefined]);
      return Response.json({ task: { id: "task/1" }, run: { id: "run/1", unread: false }, removed: true });
    },
  });

  const input = {
    name: "review", prompt: "Review changes", recurrence: "2099-01-01T00:00:00Z",
    recurrenceFormat: "once", timezone: "UTC", destination: "standalone",
  } as const;
  await expect(client.schedule.setRunUnread({ runId: "run/1", unread: false }, { signal }))
    .resolves.toMatchObject({ id: "run/1", unread: false });
  await expect(client.schedule.create(input, { signal })).resolves.toMatchObject({ id: "task/1" });
  await expect(client.schedule.update({ taskId: "task/1", status: "paused", expectedUpdatedAt: 12 }, { signal }))
    .resolves.toMatchObject({ id: "task/1" });
  await expect(client.schedule.remove({ taskId: "task/1" }, { signal })).resolves.toBeUndefined();
  expect(calls).toEqual([
    ["PATCH", "/schedules/runs/run%2F1/read", { unread: false }],
    ["POST", "/schedules/tasks", input],
    ["PATCH", "/schedules/tasks/task%2F1", { status: "paused", expectedUpdatedAt: 12 }],
    ["DELETE", "/schedules/tasks/task%2F1", undefined],
  ]);
});
