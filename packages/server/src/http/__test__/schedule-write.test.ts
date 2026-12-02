import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";

import { VykorHttpServer } from "../server.js";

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
