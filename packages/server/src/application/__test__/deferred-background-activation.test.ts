import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import type { Settings } from "@vykor/host-config";
import { SessionStore } from "@vykor/services";
import { createDefaultNodeApplication } from "../default-node-application.js";
import { StartupRecoveryService } from "../recovery/startup-recovery-service.js";
import { getDefaultSessionStorePath } from "../../daemon/paths.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
it("keeps durable runs unrecovered during validation and activates recovery exactly once", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-validation-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root); vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  const store = new SessionStore({ path: join(root, "sessions.db") });
  store.sessions.create({ id: "s1", cwd: root, model: "test" });
  store.runs.createRun({ id: "r1", sessionId: "s1" });
  const recovery = vi.spyOn(StartupRecoveryService.prototype, "run");
  const app = createDefaultNodeApplication({ store, settings: { model: "test" } as Settings, deferBackgroundActivation: true, log: () => {} });
  cleanup.push(async () => { await app.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  await app.ready();
  expect(store.runs.getRun("r1")?.status).toBe("pending");
  expect(recovery).not.toHaveBeenCalled();
  await Promise.all([app.activateBackgroundWork(), app.activateBackgroundWork()]);
  expect(store.runs.getRun("r1")?.status).toBe("interrupted");
  expect(recovery).toHaveBeenCalledTimes(1);
});

it("preserves existing attachment resource files when a deferred validation runtime closes", async () => {
  const root = mkdtempSync(join(tmpdir(), "validation-resources-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root); vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  const store = new SessionStore({ path: join(root, "sessions.db") });
  const resources = join(root, "attachment-session-resources"); mkdirSync(resources); writeFileSync(join(resources, "existing"), "preserve");
  store.sessions.create({ id: "s", cwd: root, model: "test" }); store.runs.createRun({ id: "r", sessionId: "s" });
  const app = createDefaultNodeApplication({ store, settings: { model: "test" } as Settings, deferBackgroundActivation: true, log: () => {} });
  cleanup.push(async () => { await app.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  await app.ready(); await app.close();
  expect(readFileSync(join(resources, "existing"), "utf8")).toBe("preserve");
  expect(store.runs.getRun("r")?.status).toBe("pending");
});

it("runs an enabled storage policy only after background activation, without a desktop", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-daemon-storage-policy-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const now = Date.now();
  const store = new SessionStore({ path: getDefaultSessionStorePath() });
  vi.setSystemTime(now - 2 * 86_400_000);
  store.sessions.create({ id: "old", cwd: root, model: "test" });
  vi.setSystemTime(now);
  writeFileSync(join(dirname(store.path), "storage-policy.json"), JSON.stringify({
    version: 1, enabled: true, days: 1, lastRunAt: null,
  }));

  const app = createDefaultNodeApplication({ store, settings: { model: "test" } as Settings,
    deferBackgroundActivation: true, log: () => {} });
  cleanup.push(async () => { await app.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  await app.ready();
  const policy = app.createMaintenanceService();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.sessions.get("old")).toBeTruthy();

  await Promise.all([app.activateBackgroundWork(), app.activateBackgroundWork()]);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(store.sessions.get("old")).toBeUndefined());
  expect(await policy.readPolicy()).toMatchObject({ lastRunAt: expect.any(Number) });
  expect((await policy.readCleanupAudits()).audits).toHaveLength(1);

  await app.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await policy.readCleanupAudits()).audits).toHaveLength(1);
});

it("shares the timer and manual policy run, checks edits before deletion and drains on shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-daemon-storage-drain-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const now = Date.now();
  const store = new SessionStore({ path: getDefaultSessionStorePath() });
  vi.setSystemTime(now - 2 * 86_400_000);
  store.sessions.create({ id: "old", cwd: root, model: "test" });
  vi.setSystemTime(now);

  const app = createDefaultNodeApplication({ store, settings: { model: "test" } as Settings, log: () => {} });
  cleanup.push(async () => { await app.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  await app.ready();
  const policy = app.createMaintenanceService();
  await policy.updatePolicy({ enabled: true, days: 1, expected: { enabled: false, days: 90 } });
  let finishTerminalCheck!: () => void;
  const terminals = vi.spyOn(app.terminals, "list").mockImplementationOnce(() => new Promise(resolve => {
    finishTerminalCheck = () => resolve([]);
  }));

  const manual = policy.runPolicyCleanup();
  const secondCaller = app.createMaintenanceService().runPolicyCleanup();
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(terminals).toHaveBeenCalledTimes(1);
    await policy.updatePolicy({ enabled: true, days: 30, expected: { enabled: true, days: 1 } });
  } finally {
    finishTerminalCheck?.();
  }
  const result = await manual;
  expect(await secondCaller).toEqual(result);
  expect(result.result?.skipped).toMatchObject([{ id: "old" }]);
  expect(store.sessions.get("old")?.status).toBe("idle");
  expect(await policy.readPolicy()).toMatchObject({ days: 30, lastRunAt: null });

  await policy.updatePolicy({ enabled: true, days: 1, expected: { enabled: true, days: 30 } });
  terminals.mockImplementationOnce(() => new Promise(resolve => {
    finishTerminalCheck = () => resolve([]);
  }));
  const lastRun = policy.runPolicyCleanup();
  const closed = vi.fn();
  const closing = policy.prepareDataRootMigration().then(closed);
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closed).not.toHaveBeenCalled();
    expect(terminals).toHaveBeenCalledTimes(3);
  } finally {
    finishTerminalCheck?.();
  }
  await lastRun;
  await closing;
  expect(store.sessions.get("old")?.status).toBe("idle");
  expect(closed).toHaveBeenCalledOnce();
});

it("does not automatically apply a shared policy file when a sibling database makes ownership ambiguous", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-daemon-storage-sibling-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const now = Date.now();
  const canonical = new SessionStore({ path: getDefaultSessionStorePath() });
  const sibling = new SessionStore({ path: join(root, "data", "session-runtime", "another-library") });
  vi.setSystemTime(now - 2 * 86_400_000);
  canonical.sessions.create({ id: "canonical-old", cwd: root, model: "test" });
  sibling.sessions.create({ id: "sibling-old", cwd: root, model: "test" });
  vi.setSystemTime(now);

  const app = createDefaultNodeApplication({ store: canonical, settings: { model: "test" } as Settings, log: () => {} });
  const explicit = createDefaultNodeApplication({ store: sibling, settings: { model: "test" } as Settings, log: () => {} });
  cleanup.push(async () => {
    await Promise.all([app.close(), explicit.close()]);
    canonical.close(); sibling.close(); rmSync(root, { recursive: true, force: true });
  });
  await Promise.all([app.ready(), explicit.ready()]);
  const policy = app.createMaintenanceService();
  await policy.updatePolicy({ enabled: true, days: 1, expected: { enabled: false, days: 90 } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(canonical.sessions.get("canonical-old")).toBeTruthy();
  expect(sibling.sessions.get("sibling-old")).toBeTruthy();
  expect(await policy.readPolicy()).toMatchObject({ lastRunAt: null });
});
