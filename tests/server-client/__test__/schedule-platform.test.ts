import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VykorClient } from "@rzx/client";
import { expect, it } from "vitest";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

it("reads schedules from the real daemon with the instance credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-schedule-platform-"));
  const token = "schedule-fixture-instance";
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token, logger: () => {} });
  try {
    const { url: baseUrl } = await server.listen();
    const sample = {
      prompt: "Review changes", recurrence: "2099-01-01T00:00:00.000Z",
      recurrenceFormat: "once", timezone: "UTC", destination: "standalone",
    } as const;
    const active = server.application.schedules.createTask({ ...sample, name: "Active" });
    const paused = server.application.schedules.createTask({ ...sample, name: "Paused", status: "paused" });
    const read = server.store.schedules.createRun({ taskId: active.id, cause: "manual", scheduledFor: 1 });
    const unread = server.store.schedules.createRun({ taskId: active.id, cause: "manual", scheduledFor: 2 });
    server.store.schedules.updateRun(unread.id, { status: "succeeded", unread: true });
    server.store.schedules.createRun({ taskId: paused.id, cause: "manual", scheduledFor: 3 });

    const { schedule } = new VykorClient({ baseUrl, token });
    await expect(schedule.getStatus()).resolves.toMatchObject({ tasks: 2, active: 1, paused: 1, unread: 1 });
    await expect(schedule.list({ status: "active" })).resolves.toMatchObject([{ id: active.id }]);
    await expect(schedule.list({ status: "paused" })).resolves.toMatchObject([{ id: paused.id }]);
    await expect(schedule.listRuns({ taskId: active.id, unread: false, limit: 1 }))
      .resolves.toMatchObject([{ id: read.id, unread: false }]);
    await expect(schedule.listRuns({ taskId: active.id, unread: true, limit: 1 }))
      .resolves.toMatchObject([{ id: unread.id, unread: true }]);
    await expect(new VykorClient({ baseUrl }).schedule.list()).rejects.toMatchObject({ status: 401 });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reads a lost creation receipt through the SDK after reopening the real daemon library", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-schedule-creation-"));
  const token = "schedule-creation-fixture";
  const serverOptions = { storePath: join(root, "sessions.db"), token, logger: () => {} };
  let server = new VykorHttpServer(serverOptions);
  try {
    const original = await server.listen();
    const input = {
      name: "Daily review", prompt: "Review changes", recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once", timezone: "UTC", destination: "standalone",
    } as const;
    const requestId = crypto.randomUUID();
    let dispatched = 0;
    const client = new VykorClient({ baseUrl: original.url, token, fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (init?.method === "POST" && new URL(String(url)).pathname === `/schedules/task-requests/${requestId}`) {
        expect(response.status).toBe(201);
        dispatched++;
        await response.body?.cancel();
        throw new TypeError("creation reply lost after commit");
      }
      return response;
    } });
    const creation = { libraryID: await client.session.library(), requestId };
    await expect(client.schedule.create(input, { creation })).rejects.toThrow("creation reply lost after commit");
    await server.close();

    server = new VykorHttpServer(serverOptions);
    const restarted = await server.listen();
    const { schedule } = new VykorClient({ baseUrl: restarted.url, token });
    const receipt = await schedule.reconcileCreate(creation);
    if (receipt.status !== "accepted" || !receipt.task) throw new Error("Original scheduled task is missing");
    expect(receipt.task).toMatchObject(input);
    await expect(schedule.list()).resolves.toMatchObject([{ id: receipt.task.id }]);
    await schedule.remove({ taskId: receipt.task.id });
    await expect(schedule.reconcileCreate(creation)).resolves.toEqual({ status: "accepted" });
    await expect(schedule.list()).resolves.toEqual([]);
    expect(dispatched).toBe(1);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
