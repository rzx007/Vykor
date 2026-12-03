import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionStore } from "@vykor/services";
import type { ScheduledRunRecord, ScheduledTaskRecord } from "@vykor/domain-contracts/schedules";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ScheduledTaskService,
  type ScheduleOperations,
  type ScheduledTaskServiceOptions,
} from "../scheduled-task-service.js";
import { DaemonApplication } from "../../application/daemon-application.js";
import { ScheduledTaskExecutor } from "../../application/schedule/scheduled-task-executor.js";
import { createScheduleRoutes } from "../../http/routes/schedules.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.useRealTimers();
});

function createHarness(
  execute: ScheduledTaskServiceOptions["execute"] = vi.fn(async (
    _task: ScheduledTaskRecord,
    _run: ScheduledRunRecord,
    reportSessionReady: (sessionId: string) => void,
  ) => {
    reportSessionReady("scheduled-session");
    return {
      sessionId: "scheduled-session",
      runId: "agent-run",
      summary: "Agent completed the scheduled work.",
    };
  }),
  resolveRunTarget?: ScheduledTaskServiceOptions["resolveRunTarget"],
) {
  const dir = mkdtempSync(join(tmpdir(), "vk-scheduled-service-"));
  const store = new SessionStore({ path: join(dir, "store.db") });
  store.sessions.create({
    id: "scheduled-session",
    cwd: process.cwd(),
    model: "test-model",
  });
  const service = new ScheduledTaskService({
    schedules: store.schedules,
    execute,
    resolveRunTarget,
  });
  cleanups.push(async () => {
    await service.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { execute, service, store };
}

describe("ScheduledTaskService", () => {
  it("persists one queued manual request while the scheduled occurrence is executing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-18T09:00:00Z"));
    let finishScheduled!: () => void;
    const scheduled = new Promise<void>(resolve => { finishScheduled = resolve; });
    const execute = vi.fn(async (_task: ScheduledTaskRecord, run: ScheduledRunRecord) => {
      if (run.cause === "scheduled") await scheduled;
      return { runId: `work-${run.id}`, summary: "done" };
    });
    const { service, store } = createHarness(execute);
    const app = createScheduleRoutes({ schedules: service, libraryId: store.libraryId });
    const task = service.createTask({
      name: "Queued report", prompt: "Generate a report", recurrence: "FREQ=MINUTELY",
      recurrenceFormat: "rrule", timezone: "UTC", destination: "standalone", overlapPolicy: "queue",
    });
    const path = `/tasks/${task.id}`;
    const requestId = "queued-from-second-window";
    const lookup = `${path}/run-requests/${requestId}?libraryID=${store.libraryId}`;
    const dispatch = () => app.request(`${path}/run`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId, libraryID: store.libraryId }),
    });

    try {
      await vi.advanceTimersByTimeAsync(task.nextRunAt! - Date.now());
      expect(execute).toHaveBeenCalledTimes(1);
      const discarded = await dispatch();
      expect(discarded.status).toBe(202);
      await discarded.body?.cancel();
      const receipt = await (await app.request(lookup)).json() as { runId: string };
      expect(receipt).toMatchObject({ status: "accepted", run: { status: "queued", cause: "manual" } });
      expect(await (await dispatch()).json()).toEqual(receipt);
      expect(execute).toHaveBeenCalledTimes(1);

      finishScheduled();
      await vi.advanceTimersByTimeAsync(0);
      expect(execute.mock.calls.map(([, run]) => run.cause)).toEqual(["scheduled", "manual"]);
      expect(await (await app.request(lookup)).json()).toMatchObject({
        status: "accepted", runId: receipt.runId, run: { id: receipt.runId, status: "succeeded" },
      });
    } finally { finishScheduled(); }
  });

  it.each(["retargeted", "revoked"])("keeps the original project and skips a %s fixed-window queued request", async change => {
    let finishFirst!: () => void;
    const first = new Promise<void>(resolve => { finishFirst = resolve; });
    const execute = vi.fn(async () => {
      await first;
      return { runId: "agent-run", summary: "done" };
    });
    const { service, store } = createHarness(execute, task => ({ projectIds: task.projectPaths }));
    const task = service.createTask({
      name: "Queued report", prompt: "Generate a report", recurrence: "FREQ=DAILY", recurrenceFormat: "rrule",
      timezone: "UTC", destination: "standalone", overlapPolicy: "queue", projectPaths: ["/original"],
    });
    const running = service.trigger(task.id);
    try {
      let allowed = true;
      const receipt = service.requestRun(task.id, "queued-fixed", async () => allowed);
      expect(store.schedules.getRun(receipt.runId)?.status).toBe("queued");
      expect(store.schedules.getRunTarget(receipt.runId)).toEqual({ projectIds: ["/original"] });
      if (change === "retargeted") service.updateTask(task.id, { projectPaths: ["/new-target"] });
      else allowed = false;
      finishFirst();
      await running;
      await vi.waitFor(() => expect(store.schedules.getRun(receipt.runId)?.status).toBe("skipped"));
      expect(execute).toHaveBeenCalledTimes(1);
      expect(store.schedules.getRunTarget(receipt.runId)).toEqual({ projectIds: ["/original"] });
    } finally { finishFirst(); }
  });

  it("waits for activation before starting a missed occurrence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-18T09:00:00Z"));
    const { store } = createHarness();
    const task = store.schedules.createTask({
      id: "pending-activation",
      name: "pending-activation",
      prompt: "Run after the data location is committed.",
      recurrence: "2026-08-18T08:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "chat",
      sessionId: "scheduled-session",
      missedRunPolicy: "run_once",
      nextRunAt: Date.parse("2026-08-18T08:00:00Z"),
    });
    const service = new ScheduledTaskService({
      schedules: store.schedules,
      deferStart: true,
      execute: async () => ({ runId: "agent-run", summary: "done" }),
    });
    cleanups.push(() => service.shutdown());

    await vi.advanceTimersByTimeAsync(100);
    expect(store.schedules.listRuns({ taskId: task.id })).toEqual([]);
    service.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(store.schedules.listRuns({ taskId: task.id })).toHaveLength(1);
  });

  it.each([
    {
      name: "archived chat",
      destination: "chat",
      executionMode: "local",
      archived: true,
      projectPaths: [process.cwd()],
      status: "needs_attention",
      sessionId: "source-chat",
      error: "Scheduled task chat is archived and requires user attention",
    },
    {
      name: "standalone without a model",
      destination: "standalone",
      executionMode: "local",
      archived: false,
      projectPaths: [process.cwd()],
      status: "failed",
      sessionId: undefined,
      error: "Scheduled task model is unavailable",
    },
  ] as const)(
    "retains only an existing execution chat when $name fails before readiness",
    async ({
      destination,
      executionMode,
      archived,
      projectPaths,
      status,
      sessionId,
      error,
    }) => {
      let executor!: ScheduledTaskExecutor;
      const { service, store } = createHarness(
        vi.fn((task, run, ready) => executor.execute(task, run, ready)),
      );
      store.sessions.create({
        id: "source-chat",
        cwd: process.cwd(),
        model: "test",
      });
      if (archived) store.sessions.archive("source-chat");
      executor = new ScheduledTaskExecutor({
        sessionQueries: { getSession: (id) => store.sessions.get(id) },
        sessionCommands: {
          createSession: () => {
            throw new Error("Unexpected standalone creation");
          },
        },
        sessionInteractions: {
          admitPrompt: async () => {
            throw new Error("Unexpected admission before preflight succeeded");
          },
        },
        runControl: {
          awaitRun: async () => {
            throw new Error("Unexpected run before preflight succeeded");
          },
        },
      });
      const task = service.createTask({
        name: "preflight failure",
        prompt: "work",
        recurrence: "2099-01-01T00:00:00Z",
        recurrenceFormat: "once",
        timezone: "UTC",
        destination,
        executionMode,
        sessionId: destination === "chat" ? "source-chat" : undefined,
        createdFromSessionId: "source-chat",
        projectPaths: [...projectPaths],
      });

      const result = await service.trigger(task.id);

      expect(result).toMatchObject({ status, error, unread: true });
      expect(result.sessionId).toBe(sessionId);
      expect(
        store.conversations
          .listEvents()
          .filter((event) => event.type.startsWith("scheduled.run."))
          .map((event) => {
            const run = event.payload.run as ScheduledRunRecord;
            return [run.status, run.sessionId];
          }),
      ).toEqual([
        ["queued", sessionId],
        ["running", sessionId],
        [status, sessionId],
      ]);
    },
  );

  it("publishes committed run transitions without a Scheduled page subscriber", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vk-schedule-publish-"));
    const scheduleStore = new SessionStore({ path: join(dir, "store.db") });
    const published: number[] = [];
    const deleted: string[] = [];
    const service = new ScheduledTaskService({
      schedules: scheduleStore.schedules,
      execute: async () => ({ runId: "agent", summary: "done" }),
      latestEventSeq: () => scheduleStore.conversations.latestEventSeq(),
      onDurableEvent: (cursor) => {
        for (const event of scheduleStore.conversations.listEvents({ afterSeq: cursor })) {
          if (event.type.startsWith("scheduled.run.")) published.push(event.seq);
          if (event.type === "scheduled.task.deleted") deleted.push(String(event.payload.taskId));
        }
      },
    });
    cleanups.push(async () => {
      await service.shutdown();
      scheduleStore.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const task = service.createTask({
      name: "background", prompt: "work", recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once", timezone: "UTC", destination: "standalone",
      projectPaths: [process.cwd()],
    });
    const result = await service.trigger(task.id);
    expect(published).toHaveLength(3);
    expect(new Set(published).size).toBe(3);
    expect(result.status).toBe("succeeded");
    service.removeTask(task.id);
    expect(deleted).toEqual([task.id]);
  });
  it("persists a run session as soon as execution reports it", async () => {
    let releaseExecution!: () => void;
    let executionStarted!: (
      reportSessionReady: ((sessionId: string) => void) | undefined,
    ) => void;
    const executionGate = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const started = new Promise<((sessionId: string) => void) | undefined>(
      (resolve) => {
        executionStarted = resolve;
      },
    );
    const { service, store } = createHarness(
      vi.fn(async (_task, _run, reportSessionReady) => {
        executionStarted(reportSessionReady);
        await executionGate;
        return {
          sessionId: "scheduled-session",
          runId: "agent-run",
          summary: "done",
        };
      }),
    );
    const task = service.createTask({
      name: "early-session-link",
      prompt: "Run in a new conversation.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "standalone",
      projectPaths: [process.cwd()],
    });

    const pending = service.trigger(task.id);
    const reportSessionReady = await started;
    reportSessionReady?.("scheduled-session");
    const running = store.schedules.listRuns({ taskId: task.id })[0];
    releaseExecution();
    await pending;

    expect(reportSessionReady).toBeTypeOf("function");
    expect(running).toMatchObject({
      status: "running",
      sessionId: "scheduled-session",
    });
  });

  it("is composed with store.schedules instead of legacy Store methods", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vk-schedule-composition-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    const application = new DaemonApplication({
      store,
      settings: {
        apiFormat: "anthropic",
        model: "test-model",
        maxTurns: 1,
        permission: { mode: "full_auto" },
        sandbox: { enabled: false },
        memory: { enabled: false },
      },
      log: () => undefined,
    });
    try {
      expect(application.schedules.listTasks()).toEqual([]);
    } finally {
      await application.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("interrupts active runs before reading tasks during startup", async () => {
    const calls: string[] = [];
    const schedules: ScheduleOperations = {
      interruptActiveRuns: (reason) => {
        calls.push(`interrupt:${reason}`);
        return 0;
      },
      listTasks: () => {
        calls.push("listTasks");
        return [];
      },
      listRuns: () => [],
      getRun: () => undefined,
      listActivityRuns: () => [],
      getTask: () => undefined,
      createTask: () => {
        throw new Error("unused");
      },
      getTaskCreationRequest: () => undefined,
      createTaskForRequest: () => { throw new Error("unused"); },
      updateTask: () => {
        throw new Error("unused");
      },
      deleteTask: () => false,
      createRun: () => {
        throw new Error("unused");
      },
      getManualRunRequest: () => undefined,
      createManualRunRequest: () => {
        throw new Error("unused");
      },
      updateRun: () => {
        throw new Error("unused");
      },
      linkRunSession: () => {
        throw new Error("unused");
      },
    };
    const service = new ScheduledTaskService({
      schedules,
      execute: async () => {
        throw new Error("unused");
      },
    });
    cleanups.push(() => service.shutdown());

    expect(calls).toEqual([
      "interrupt:Daemon restarted while the scheduled task was running",
      "listTasks",
    ]);
  });

  it("routes task and run workflows through all schedule operations", async () => {
    const task: ScheduledTaskRecord = {
      id: "task-fake",
      name: "fake",
      prompt: "fake",
      recurrence: "2099-01-01T00:00:00.000Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      status: "active",
      destination: "standalone",
      projectPaths: [],
      executionMode: "local",
      skillNames: [],
      pluginNames: [],
      permissionProfile: { mode: "workspace_write" },
      overlapPolicy: "skip",
      missedRunPolicy: "skip",
      createdBy: "user",
      runCount: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const run: ScheduledRunRecord = {
      id: "run-fake",
      taskId: task.id,
      cause: "manual",
      status: "queued",
      scheduledFor: 1,
      unread: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const schedules: ScheduleOperations = {
      interruptActiveRuns: vi.fn(() => 0),
      listTasks: vi.fn(() => []),
      getTask: vi.fn(() => task),
      createTask: vi.fn(() => task),
      getTaskCreationRequest: vi.fn(),
      createTaskForRequest: vi.fn((_input, request) => ({ created: true as const, receipt: { fingerprint: request.fingerprint, task } })),
      updateTask: vi.fn(
        (_id, patch) => ({ ...task, ...patch }) as ScheduledTaskRecord,
      ),
      deleteTask: vi.fn(() => true),
      createRun: vi.fn(() => run),
      getManualRunRequest: vi.fn(),
      createManualRunRequest: vi.fn(() => ({ created: true as const, run })),
      listRuns: vi.fn(() => []),
      getRun: vi.fn(() => run),
      listActivityRuns: vi.fn(() => []),
      updateRun: vi.fn(
        (_id, patch) => ({ ...run, ...patch }) as ScheduledRunRecord,
      ),
      linkRunSession: vi.fn(
        (_id, sessionId) => ({ ...run, sessionId }) as ScheduledRunRecord,
      ),
    };
    const service = new ScheduledTaskService({
      schedules,
      execute: async (_task, _run, reportSessionReady) => {
        reportSessionReady("s1");
        return { runId: "r1", summary: "done" };
      },
    });
    cleanups.push(() => service.shutdown());

    service.status();
    service.listTasks();
    service.getTask(task.id);
    service.listRuns();
    service.getRun(run.id);
    service.listActivityRuns();
    service.createTask(task);
    service.createTaskForRequest(task, { requestId: "create-fixture", fingerprint: "digest" });
    service.updateTask(task.id, { name: "updated" });
    service.removeTask(task.id);
    service.markRunRead(run.id);
    await service.trigger(task.id);
    service.requestRun(task.id, "manual-fixture");
    await service.shutdown();

    for (const operation of Object.values(schedules)) {
      expect(operation).toHaveBeenCalled();
    }
  });

  it("runs a saved Agent prompt and projects its Session run result", async () => {
    const { execute, service, store } = createHarness();
    const task = service.createTask({
      name: "deployment-follow-up",
      prompt: "Check the deployment and report the result.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
      createdBy: "agent",
      createdFromSessionId: "chat-1",
    });

    const run = await service.trigger(task.id);

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        id: task.id,
        prompt: expect.stringContaining("deployment"),
      }),
      expect.objectContaining({ taskId: task.id, cause: "manual" }),
      expect.any(Function),
    );
    expect(run).toMatchObject({
      status: "succeeded",
      sessionId: "scheduled-session",
      runId: "agent-run",
      unread: true,
    });
    expect(store.schedules.getTask(task.id)).toMatchObject({
      status: "completed",
      runCount: 1,
    });
  });

  it("preserves worktree intent without silently changing it to local execution", () => {
    const { service } = createHarness();
    const task = service.createTask({
      name: "isolated-review",
      prompt: "Review the repository.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "standalone",
      projectPaths: [process.cwd()],
      executionMode: "worktree",
    });

    expect(task.executionMode).toBe("worktree");
    expect(() =>
      service.createTask({
        name: "invalid-chat-worktree",
        prompt: "Review the repository.",
        recurrence: "2099-01-01T00:00:00Z",
        recurrenceFormat: "once",
        timezone: "UTC",
        destination: "chat",
        sessionId: "chat-1",
        executionMode: "worktree",
      }),
    ).toThrow(/standalone destination/);
    expect(() =>
      service.createTask({
        name: "invalid-outside-worktree",
        prompt: "Review without a project.",
        recurrence: "2099-01-01T00:00:00Z",
        recurrenceFormat: "once",
        timezone: "UTC",
        destination: "standalone",
        projectPaths: [],
        executionMode: "worktree",
      }),
    ).toThrow(/at least one project path/);
    expect(() =>
      service.createTask({
        name: "invalid-chat-policy",
        prompt: "Review without writes.",
        recurrence: "2099-01-01T00:00:00Z",
        recurrenceFormat: "once",
        timezone: "UTC",
        destination: "chat",
        sessionId: "chat-1",
        permissionProfile: { mode: "read_only" },
      }),
    ).toThrow(/inherit their conversation runtime/);
  });

  it("accepts standalone tasks without a project for outside-project runs", () => {
    const { service } = createHarness();
    const task = service.createTask({
      name: "outside-project-briefing",
      prompt: "Summarize today's general priorities.",
      recurrence: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      recurrenceFormat: "rrule",
      timezone: "Asia/Shanghai",
      destination: "standalone",
      projectPaths: [],
      executionMode: "local",
      model: "gpt-test",
    });

    expect(task).toMatchObject({ destination: "standalone", projectPaths: [] });
    expect(() =>
      service.updateTask(task.id, {
        destination: "chat",
        sessionId: "chat-1",
        model: "",
        effort: "",
        permissionProfile: { mode: "workspace_write" },
      }),
    ).not.toThrow();
  });

  it("accepts non-enum effort values and clears an empty effort", () => {
    const { service } = createHarness();
    const task = service.createTask({
      name: "effort-briefing",
      prompt: "Run with a high reasoning effort.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "standalone",
      projectPaths: [],
      effort: "xhigh",
    });
    expect(task.effort).toBe("xhigh");

    const cleared = service.updateTask(task.id, { effort: "" });
    expect(cleared.effort).toBeUndefined();
  });

  it("runs one missed occurrence after daemon recovery when requested", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-18T09:00:00Z"));
    const dir = mkdtempSync(join(tmpdir(), "vk-scheduled-recovery-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    store.schedules.createTask({
      id: "missed-task",
      name: "missed-review",
      prompt: "Review the missed interval.",
      recurrence: "2026-08-18T08:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
      missedRunPolicy: "run_once",
      nextRunAt: Date.parse("2026-08-18T08:00:00Z"),
    });
    const execute = vi.fn(async () => ({
      sessionId: "chat-1",
      runId: "recovered-run",
      summary: "Recovered missed run.",
    }));
    const service = new ScheduledTaskService({
      schedules: store.schedules,
      execute,
    });
    cleanups.push(async () => {
      await service.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    await vi.runAllTimersAsync();

    expect(execute).toHaveBeenCalledOnce();
    expect(store.schedules.getTask("missed-task")).toMatchObject({
      status: "completed",
      runCount: 1,
    });
  });

  it("completes a recurring task after a successful run when requested", async () => {
    const { service, store } = createHarness();
    const task = service.createTask({
      name: "finish-on-success",
      prompt: "Complete the recurring objective.",
      recurrence: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
      stopPolicy: { stopWhenCompleted: true },
    });

    await service.trigger(task.id);

    const completed = store.schedules.getTask(task.id);
    expect(completed).toMatchObject({
      status: "completed",
      runCount: 1,
    });
    expect(completed?.nextRunAt).toBeUndefined();
  });

  it("does not create skipped runs when a task is updated during an active run", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T10:00:00Z"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await gate;
      return {
        sessionId: "chat-1",
        runId: "slow-run",
        summary: "Still running.",
      };
    });
    const { service, store } = createHarness(execute);
    const task = service.createTask({
      name: "live-update",
      prompt: "Original prompt.",
      recurrence: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
    });
    store.schedules.updateTask(task.id, {
      nextRunAt: Date.parse("2026-08-20T09:00:00Z"),
    });

    const running = service.trigger(task.id);
    await Promise.resolve();
    service.updateTask(task.id, { prompt: "Updated during the run." });
    await vi.runOnlyPendingTimersAsync();

    release();
    await running;

    expect(
      store.schedules
        .listRuns({ taskId: task.id })
        .filter((run) => run.status === "skipped"),
    ).toHaveLength(0);
  });

  it("does not restore a run session after that link is cleared during execution", async () => {
    let releaseExecution!: () => void;
    let sessionLinked!: () => void;
    const executionGate = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const linked = new Promise<void>((resolve) => {
      sessionLinked = resolve;
    });
    const { service, store } = createHarness(
      vi.fn(async (_task, _run, reportSessionReady) => {
        reportSessionReady("scheduled-session");
        sessionLinked();
        await executionGate;
        return {
          sessionId: "scheduled-session",
          runId: "agent-run",
          summary: "done",
        };
      }),
    );
    const task = service.createTask({
      name: "deleted-session",
      prompt: "Run in a disposable conversation.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "standalone",
      projectPaths: [process.cwd()],
    });

    const pending = service.trigger(task.id);
    await linked;
    const runId = store.schedules.listRuns({ taskId: task.id })[0]!.id;
    (store as any).storage.database.connection
      .prepare("UPDATE scheduled_run SET session_id = NULL WHERE id = ?")
      .run(runId);
    releaseExecution();
    await pending;

    expect(store.schedules.getRun(runId)?.sessionId).toBeUndefined();
  });

  it("does not link a session that was deleted before the executor reports it", async () => {
    let reportSessionReady!: (sessionId: string) => void;
    let releaseExecution!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const execute = vi.fn(async (
      _task: ScheduledTaskRecord,
      _run: ScheduledRunRecord,
      report: (id: string) => void,
    ) => {
      reportSessionReady = report;
      markStarted();
      await gate;
      return { runId: "agent-run", summary: "done" };
    });
    const { service, store } = createHarness(execute);
    store.sessions.create({ id: "deleted-session", cwd: process.cwd(), model: "test" });
    const task = service.createTask({
      name: "late-session-link", prompt: "work", recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once", timezone: "UTC", destination: "standalone",
      projectPaths: [process.cwd()],
    });

    const pending = service.trigger(task.id);
    await started;
    store.conversationTransactions.deleteSessionTree("deleted-session");
    reportSessionReady("deleted-session");
    releaseExecution();
    const run = await pending;

    expect(run.sessionId).toBeUndefined();
  });

  it("ignores an installed timer after the task is paused outside the scheduler", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T10:00:00Z"));
    const { execute, service, store } = createHarness();
    const task = service.createTask({
      name: "externally-paused",
      prompt: "Do not run after the source chat is deleted.",
      recurrence: "RRULE:FREQ=MINUTELY",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
    });
    store.schedules.updateTask(task.id, { status: "paused", nextRunAt: null });

    await vi.advanceTimersByTimeAsync(60_000);

    expect(execute).not.toHaveBeenCalled();
    expect(store.schedules.listRuns({ taskId: task.id })).toEqual([]);
  });

  it("does not start a queued run after the task is paused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate;
        return {
          sessionId: "chat-1",
          runId: "active-run",
          summary: "Active run finished.",
        };
      })
      .mockResolvedValue({
        sessionId: "chat-1",
        runId: "queued-run",
        summary: "Queued run finished.",
      });
    const { service } = createHarness(execute);
    const task = service.createTask({
      name: "pause-queued-run",
      prompt: "Do not start after pause.",
      recurrence: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
      overlapPolicy: "queue",
    });

    const running = service.trigger(task.id);
    await Promise.resolve();
    const queued = service.trigger(task.id);
    service.updateTask(task.id, { status: "paused" });
    release();

    await running;
    const queuedRun = await queued;

    expect(execute).toHaveBeenCalledOnce();
    expect(queuedRun.status).toBe("skipped");
  });

  it("does not start a queued run while the service is shutting down", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate;
        return {
          sessionId: "chat-1",
          runId: "active-run",
          summary: "Active run finished.",
        };
      })
      .mockResolvedValue({
        sessionId: "chat-1",
        runId: "queued-run",
        summary: "Queued run finished.",
      });
    const { service } = createHarness(execute);
    const task = service.createTask({
      name: "shutdown-queued-run",
      prompt: "Do not start during shutdown.",
      recurrence: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
      overlapPolicy: "queue",
    });

    const running = service.trigger(task.id);
    await Promise.resolve();
    const queued = service.trigger(task.id);
    const shuttingDown = service.shutdown();
    release();

    await running;
    await shuttingDown;
    const queuedRun = await queued;

    expect(execute).toHaveBeenCalledOnce();
    expect(queuedRun.status).toBe("skipped");
    expect(service.status().executing).toBe(0);
  });

  it("settles an accepted run waiting for authorization before shutdown returns", async () => {
    const first = Promise.withResolvers<void>();
    const checking = Promise.withResolvers<void>();
    const authorization = Promise.withResolvers<boolean>();
    const execute = vi.fn(async () => {
      await first.promise;
      return { runId: "scheduled-agent-run", summary: "done" };
    });
    const { service, store } = createHarness(execute);
    const task = service.createTask({
      name: "Shutdown during authorization", prompt: "Generate a report", recurrence: "FREQ=DAILY",
      recurrenceFormat: "rrule", timezone: "UTC", destination: "standalone", overlapPolicy: "queue",
    });
    const running = service.trigger(task.id);
    const queued = service.requestRun(task.id, "shutdown-while-authorizing", () => {
      checking.resolve();
      return authorization.promise;
    });

    first.resolve();
    await running;
    await checking.promise;
    let closed = false;
    const closing = service.shutdown().then(() => { closed = true; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(closed).toBe(false);
    } finally {
      authorization.resolve(true);
      await closing;
    }
    expect(execute).toHaveBeenCalledOnce();
    expect(store.schedules.getRun(queued.runId)).toMatchObject({ status: "skipped", finishedAt: expect.any(Number) });
  });

  it("reinstalls an edited recurrence after a manual run finishes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T10:00:00Z"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate;
        return {
          sessionId: "chat-1",
          runId: "manual-run",
          summary: "Manual run finished.",
        };
      })
      .mockResolvedValue({
        sessionId: "chat-1",
        runId: "scheduled-run",
        summary: "Scheduled run finished.",
      });
    const { service, store } = createHarness(execute);
    const task = service.createTask({
      name: "once-to-rrule",
      prompt: "Become recurring while running.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
    });

    const running = service.trigger(task.id);
    await Promise.resolve();
    service.updateTask(task.id, {
      recurrence: "RRULE:FREQ=MINUTELY",
      recurrenceFormat: "rrule",
    });
    release();
    await running;

    expect(store.schedules.getTask(task.id)).toMatchObject({
      status: "active",
      recurrenceFormat: "rrule",
      runCount: 1,
    });

    await vi.advanceTimersByTimeAsync(60_000);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(store.schedules.getTask(task.id)).toMatchObject({
      status: "active",
      runCount: 2,
    });
  });

  it("keeps a task paused when its active run finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await gate;
      return {
        sessionId: "chat-1",
        runId: "paused-run",
        summary: "Run finished after pause.",
      };
    });
    const { service, store } = createHarness(execute);
    const task = service.createTask({
      name: "pause-during-run",
      prompt: "Pause while this runs.",
      recurrence: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
    });

    const running = service.trigger(task.id);
    await Promise.resolve();
    service.updateTask(task.id, { status: "paused" });
    release();
    await running;

    const paused = store.schedules.getTask(task.id);
    expect(paused).toMatchObject({
      status: "paused",
      runCount: 1,
    });
    expect(paused?.nextRunAt).toBeUndefined();
  });

  it("completes an exhausted RRULE after its final scheduled timer fires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00Z"));
    let markExecutionStarted!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      markExecutionStarted = resolve;
    });
    const execute = vi.fn(async () => {
      markExecutionStarted();
      return {
        sessionId: "chat-1",
        runId: "final-run",
        summary: "Last occurrence finished.",
      };
    });
    const { service, store } = createHarness(execute);
    const task = service.createTask({
      name: "until-exhausted",
      prompt: "Run the final occurrence.",
      recurrence: "RRULE:FREQ=MINUTELY;UNTIL=20260820T120100Z",
      recurrenceFormat: "rrule",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
    });

    await vi.advanceTimersByTimeAsync(60_000);
    await executionStarted;
    await Promise.resolve();

    expect(execute).toHaveBeenCalledOnce();
    expect(store.schedules.getTask(task.id)).toMatchObject({
      status: "completed",
      runCount: 1,
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("allows updating a completed task and triggering it manually", async () => {
    const { service, store } = createHarness();
    const task = service.createTask({
      name: "completed-one-time",
      prompt: "One-time run prompt.",
      recurrence: "2099-01-01T00:00:00Z",
      recurrenceFormat: "once",
      timezone: "UTC",
      destination: "chat",
      sessionId: "chat-1",
    });

    await service.trigger(task.id);
    expect(store.schedules.getTask(task.id)?.status).toBe("completed");

    // Simulate that the one-time date has passed into history
    store.schedules.updateTask(task.id, {
      recurrence: "2020-01-01T00:00:00Z",
    });

    // Updating non-schedule fields should succeed without "One-time schedule is not in the future"
    expect(() => {
      service.updateTask(task.id, {
        prompt: "Updated prompt for completed task",
      });
    }).not.toThrow();

    expect(store.schedules.getTask(task.id)?.prompt).toBe(
      "Updated prompt for completed task",
    );

    // Manually triggering a completed task should also succeed
    const run = await service.trigger(task.id);
    expect(run.status).toBe("succeeded");
    expect(store.schedules.getTask(task.id)?.status).toBe("completed");
  });
});
