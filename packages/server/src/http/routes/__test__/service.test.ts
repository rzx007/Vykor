import { describe, expect, it, vi } from "vitest";
import type { InstalledPluginRecord, PreparePluginPublication } from "@vykor/plugins";
import { DaemonControlService } from "../../../application/control/daemon-control-service.js";
import { DaemonOperationGate } from "../../../application/control/daemon-operation-gate.js";
import { PluginInUseError } from "../../../application/plugins/plugin-publication.js";
import { createServiceRoutes } from "../service.js";

function archiveUpload(metadata: Record<string, unknown>, filename = "plugin.zip"): RequestInit {
  const form = new FormData();
  form.set("metadata", JSON.stringify({ cwd: "C:/workspace", ...metadata }));
  form.set("archive", new File(["plugin bytes"], filename));
  return { method: "POST", body: form };
}

const previousPlugin: InstalledPluginRecord = {
  id: "dev.example.plugin", scope: "user", enabled: true, currentVersion: "1.0.0",
  cachePath: "C:/plugin-cache", requestedPermissions: [], approvedPermissions: [],
  installedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

function createPluginRoutes() {
  const release = vi.fn();
  const beforePublish = vi.fn(async () => ({ release }));
  const onAdded = vi.fn();
  const persist = vi.fn();
  const update = async ({ id, beforePublish }: { id: string; beforePublish?: PreparePluginPublication }) => {
    const lease = await beforePublish?.(previousPlugin, id, async () => {});
    try {
      persist();
      return { message: "updated" };
    } finally {
      lease?.release();
    }
  };
  const pluginService = {
    async list() {
      return { plugins: [], warnings: [] };
    },
    setEnabled: update,
    uninstall: update,
  };
  const control = createPluginControl();
  const routes = createServiceRoutes({
    pluginService,
    pluginInstallLifecycle: { beforePublish, onAdded },
    control,
  });
  return { routes, control, beforePublish, onAdded, persist, release };
}

function createUsageRoutes(usage: ReturnType<typeof vi.fn>) {
  return createServiceRoutes({
    contextService: {
      async preview() {
        return { report: "preview" };
      },
      async status() {
        return { report: "status" };
      },
      usage,
    },
    control: {
      acquireGlobalMutation: vi.fn(() => ({ release: vi.fn() })),
      closeAllRuntimes: vi.fn(async () => {}),
      closeRuntimesForCwd: vi.fn(async () => {}),
      runtimeInspectionAvailable: false,
      async inspectRuntimeHooks() {
        return [];
      },
      sessionExists() {
        return false;
      },
    },
  });
}

describe("user-scoped plugin mutation routes", () => {
  it("requires a maintenance lifecycle before changing plugin state", async () => {
    const setEnabled = vi.fn(async () => ({ message: "disabled" }));
    const routes = createServiceRoutes({
      pluginService: { list: vi.fn(), setEnabled },
      control: createPluginControl(),
    });

    const response = await routes.request("/plugins/dev.example.plugin/disable", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: "C:/workspace" }),
    });

    expect(response.status).toBe(501);
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it("does not persist a disable when the previous backend has not confirmed exit", async () => {
    const context = createPluginRoutes();
    context.beforePublish.mockRejectedValueOnce(new Error("backend close unconfirmed"));
    const response = await context.routes.request("/plugins/dev.example.plugin/disable", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: "C:/workspace" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "backend close unconfirmed" });
    expect(context.persist).not.toHaveBeenCalled();
    expect(context.onAdded).not.toHaveBeenCalled();
  });

  it.each([
    ["/plugins/install-local", { sourcePath: "C:/plugin", scope: "user" }],
    ["/plugins/link-local", { sourcePath: "C:/plugin", scope: "user" }],
    ["/plugins/archive/install", { expectedArchiveDigest: "digest" }],
    ["/plugins/git/install", { url: "https://example.test/plugin.git", expectedSourceDigest: "digest" }],
  ] as const)("installs through %s during active work without closing runtimes or cancelling plugin actions", async (path, source) => {
    const acquireGlobalMutation = vi.fn(() => undefined);
    const closeAllRuntimes = vi.fn(async () => {});
    const onAdded = vi.fn();
    const withMutation = vi.fn(async <T>(_scope: unknown, work: () => Promise<T>): Promise<T> => work());
    const install = vi.fn(async () => ({ message: "Installed plugin 'dev.example'." }));
    const routes = createServiceRoutes({
      pluginService: { list: async () => ({ plugins: [], warnings: [] }), setEnabled: vi.fn(),
        installLocal: install, installArchive: install, installGit: install },
      pluginLifecycle: { tryWithMaintenance: withMutation },
      pluginInstallLifecycle: { onAdded },
      control: { ...createPluginControl(), acquireGlobalMutation, closeAllRuntimes },
    });
    const response = await routes.request(path, path === "/plugins/archive/install" ? archiveUpload({ approvedPermissions: [], ...source }) : {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: "C:/workspace", approvedPermissions: [], ...source }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ message: expect.stringContaining("能力就绪后") });
    expect(install).toHaveBeenCalledOnce();
    expect(acquireGlobalMutation).not.toHaveBeenCalled();
    expect(closeAllRuntimes).not.toHaveBeenCalled();
    expect(withMutation).not.toHaveBeenCalled();
    expect(onAdded).toHaveBeenCalledOnce();
  });
  it.each([
    [
      "enable",
      "/plugins/dev.example.plugin/enable",
      "POST",
      { cwd: "C:/workspace" },
    ],
    [
      "disable",
      "/plugins/dev.example.plugin/disable",
      "POST",
      { cwd: "C:/workspace" },
    ],
    [
      "uninstall",
      "/plugins/dev.example.plugin",
      "DELETE",
      { cwd: "C:/workspace" },
    ],
  ] as const)(
    "checks the previous plugin before publishing %s",
    async (action, path, method, body) => {
      const context = createPluginRoutes();

      const response = await context.routes.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(200);
      expect(context.beforePublish).toHaveBeenCalledWith({
        action, pluginId: previousPlugin.id, previous: previousPlugin, verifyCurrent: expect.any(Function),
      });
      expect(context.control.acquireGlobalMutation).not.toHaveBeenCalled();
      expect(context.control.closeAllRuntimes).not.toHaveBeenCalled();
      expect(context.control.closeRuntimesForCwd).not.toHaveBeenCalled();
      expect(context.persist).toHaveBeenCalledOnce();
      expect(context.onAdded).not.toHaveBeenCalled();
      expect(context.release).toHaveBeenCalledOnce();
    },
  );
});

function createPluginControl() {
  return {
    acquireGlobalMutation: vi.fn(() => ({ release: vi.fn() })),
    closeAllRuntimes: vi.fn(async () => {}),
    closeRuntimesForCwd: vi.fn(async () => {}),
    runtimeInspectionAvailable: false,
    inspectRuntimeHooks: vi.fn(async () => []), sessionExists: vi.fn(() => false),
  };
}

/** 路由层测试只借构造参数类型搭最小上下文；不直接引用含存储类型的上下文接口。 */
type ControlContext = ConstructorParameters<typeof DaemonControlService>[0];

it("keeps plugin revocation out of a paired catalog load while allowing catalog-only reads", async () => {
  const gate = new DaemonOperationGate();
  const session = { id: "s1", cwd: "/session-workspace" };
  const control = new DaemonControlService({
    operationGate: gate,
    store: { sessions: { get: (id: string) => id === session.id ? session : undefined } },
    runControl: { hasAnyActiveRuns: () => false },
    agentPool: { hasActiveWork: () => false },
  } as ControlContext);
  const usageStarted = Promise.withResolvers<void>();
  const usageFinished = Promise.withResolvers<void>();
  const composerCatalog = vi.fn(async ({ sessionId }: { cwd: string; sessionId?: string }) => {
    if (sessionId) {
      usageStarted.resolve();
      await usageFinished.promise;
    }
    return { commands: [], plugins: [] };
  });
  const persist = vi.fn();
  const setEnabled = async ({ id, beforePublish }: { id: string; beforePublish?: PreparePluginPublication }) => {
    const lease = await beforePublish?.(previousPlugin, id, async () => {});
    try {
      persist();
      return { message: "disabled" };
    } finally {
      lease?.release();
    }
  };
  const routes = createServiceRoutes({
    contextService: { composerCatalog, usage: vi.fn(), preview: vi.fn(), status: vi.fn() },
    pluginService: { list: vi.fn(), setEnabled },
    pluginInstallLifecycle: { async beforePublish() {
      const lease = control.acquireGlobalMutation();
      if (!lease) throw new PluginInUseError();
      return lease;
    } },
    control,
  });
  const disable = () => routes.request("/plugins/fixture/disable", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: session.cwd }),
  });
  const path = `/context/composer-catalog?cwd=/catalog&sessionId=${session.id}`;
  const paired = routes.request(path);
  try {
    expect(await Promise.race([usageStarted.promise.then(() => "started"), Promise.resolve(paired).then(() => "response")])).toBe("started");
    expect((await disable()).status).toBe(409);
    expect(persist).not.toHaveBeenCalled();
    expect(gate.tryEnterBarrier({ kind: "session", sessionId: session.id, cwd: session.cwd }, () => true)).toBeUndefined();
    expect(gate.tryEnterBarrier({ kind: "cwd", cwd: session.cwd }, () => true)).toBeUndefined();
  } finally {
    usageFinished.resolve();
    await paired;
  }
  expect((await disable()).status).toBe(200);

  const mutating = control.acquireGlobalMutation()!;
  try {
    expect(await (await routes.request(path)).json()).toEqual({ commands: [], plugins: [], contextUsage: null });
    expect(composerCatalog).toHaveBeenLastCalledWith({ cwd: "/catalog" });
    expect(await (await routes.request("/context/composer-catalog?cwd=/catalog")).json()).toEqual({ commands: [], plugins: [] });
  } finally {
    mutating.release();
  }
});

describe("skill marketplace install route", () => {
  it("admits conversations during preparation and leaves runtimes alone when verification fails", async () => {
    const gate = new DaemonOperationGate();
    const acquireGlobalMutation = vi.fn(() => gate.tryEnterBarrier({ kind: "global" }, () => true));
    const closeAllRuntimes = vi.fn(async () => {});
    const preparing = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const id = "market-sample";
    const version = "1.0.0";
    const sha256 = "a".repeat(64);
    const skillService = {
      list: () => ({ skills: [], projects: [], warnings: [] }),
      remove: vi.fn(),
      async prepareMarketplaceInstall() {
        preparing.resolve();
        await respond.promise;
        throw new Error("技能包摘要校验失败。");
      },
    };
    const routes = createServiceRoutes({
      skillService,
      control: { ...createPluginControl(), acquireGlobalMutation, closeAllRuntimes },
    });
    const request = routes.request("/skills/marketplace/install", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, version, sha256, scope: "personal" }),
    });

    try {
      expect(await Promise.race([
        preparing.promise.then(() => "prepare"),
        request.then(() => "response"),
      ])).toBe("prepare");
      const conversation = gate.enter({ sessionId: "conversation", cwd: "/workspace" });
      conversation.release();
      respond.resolve();
      expect((await request).status).toBe(400);
      expect(acquireGlobalMutation).not.toHaveBeenCalled();
      expect(closeAllRuntimes).not.toHaveBeenCalled();
    } finally {
      respond.resolve();
      await request;
    }
  });
});

describe("plugin archive routes", () => {
  it("previews without refreshing and schedules a soft refresh only after installation", async () => {
    const release = vi.fn();
    const acquireGlobalMutation = vi.fn(() => ({ release }));
    const closeAllRuntimes = vi.fn(async () => {});
    const onAdded = vi.fn();
    const temporaryPaths: string[] = [];
    const inspectUpload = (archivePath: string) => {
      expect(archivePath).toMatch(/[\\/]archive\.tar\.gz$/);
      temporaryPaths.push(archivePath);
    };
    const previewArchive = vi.fn(async ({ archivePath }: { archivePath: string }) => {
      inspectUpload(archivePath);
      return {
        archiveDigest: "a".repeat(64), identity: { id: "dev.example.archive", name: "archive", version: "1" },
        requestedPermissions: [], approvalRequired: false, inventory: { skills: 1 }, diagnostics: [],
      };
    });
    const installArchive = vi.fn(async ({ archivePath }: { archivePath: string }) => {
      inspectUpload(archivePath);
      return { message: "Installed plugin 'dev.example.archive'." };
    });
    const routes = createServiceRoutes({
      pluginService: { list: async () => ({ plugins: [], warnings: [] }), setEnabled: async () => ({ message: "" }), previewArchive, installArchive } as any,
      pluginInstallLifecycle: { onAdded },
      control: {
        acquireGlobalMutation, closeAllRuntimes,
        closeRuntimesForCwd: vi.fn(async () => {}), runtimeInspectionAvailable: false,
        inspectRuntimeHooks: vi.fn(async () => []), sessionExists: vi.fn(() => false),
      },
    });

    await expect((await routes.request("/plugins/archive/preview", archiveUpload({}, "../../candidate.TGZ"))).json())
      .resolves.toMatchObject({ archiveDigest: "a".repeat(64) });
    expect(acquireGlobalMutation).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();

    const approval = { expectedArchiveDigest: "a".repeat(64), approvedPermissions: ["desktop:render"], allowSourceChange: true };
    expect((await routes.request("/plugins/archive/install", archiveUpload(approval, "bundle.TAR.GZ"))).status).toBe(200);
    expect(installArchive).toHaveBeenCalledWith({ cwd: "C:/workspace", archivePath: temporaryPaths[1], ...approval, beforePublish: expect.any(Function) });
    expect(temporaryPaths).toHaveLength(2);
    expect(new Set(temporaryPaths).size).toBe(2);
    expect(acquireGlobalMutation).not.toHaveBeenCalled();
    expect(closeAllRuntimes).not.toHaveBeenCalled();
    expect(onAdded).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
  });

  it("rejects the previous JSON path, malformed metadata, and oversized uploads before using the archive backend", async () => {
    const previewArchive = vi.fn();
    const routes = createServiceRoutes({
      pluginService: { list: async () => ({ plugins: [], warnings: [] }), setEnabled: vi.fn(), previewArchive },
      control: {
        ...createPluginControl(),
        acquireGlobalMutation: vi.fn(() => ({ release: vi.fn() })),
        closeAllRuntimes: vi.fn(async () => {}), closeRuntimesForCwd: vi.fn(async () => {}), runtimeInspectionAvailable: false,
        inspectRuntimeHooks: vi.fn(async () => []), sessionExists: vi.fn(() => false),
      },
    });

    const path = "/plugins/archive/preview";
    const response = await routes.request(path, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: "C:/workspace", archivePath: "C:/old.zip" }) });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: "plugin_archive_invalid_request" });
    const malformed = archiveUpload({});
    (malformed.body as FormData).set("metadata", "{");
    expect((await routes.request(path, malformed)).status).toBe(400);
    expect((await routes.request(path, archiveUpload({}, "bundle.zip.exe"))).status).toBe(400);
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(102 * 1024 * 1024));
      controller.close();
    } });
    const url = "http://daemon.test" + path;
    const oversized = await routes.request(new Request(url, { method: "POST", body, duplex: "half",
      headers: { "content-type": "multipart/form-data; boundary=archive" } }));
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toMatchObject({ code: "plugin_archive_too_large" });
    expect(previewArchive).not.toHaveBeenCalled();
  });

  it("does not refresh or close runtimes when installation fails", async () => {
    const release = vi.fn();
    const closeAllRuntimes = vi.fn(async () => {});
    const onAdded = vi.fn();
    let temporaryPath = "";
    const routes = createServiceRoutes({
      pluginService: {
        list: async () => ({ plugins: [], warnings: [] }), setEnabled: async () => ({ message: "" }),
        installArchive: async ({ archivePath }: { archivePath: string }) => {
          temporaryPath = archivePath;
          throw { body: { code: "plugin_archive_changed", message: "Select the archive again", diagnostics: [] } };
        },
      } as any,
      pluginInstallLifecycle: { onAdded },
      control: {
        acquireGlobalMutation: vi.fn(() => ({ release })), closeAllRuntimes,
        closeRuntimesForCwd: vi.fn(async () => {}), runtimeInspectionAvailable: false,
        inspectRuntimeHooks: vi.fn(async () => []), sessionExists: vi.fn(() => false),
      },
    });

    const response = await routes.request("/plugins/archive/install", archiveUpload({ expectedArchiveDigest: "a".repeat(64), approvedPermissions: [] }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: "plugin_archive_changed", message: "Select the archive again", diagnostics: [] });
    expect(closeAllRuntimes).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(temporaryPath).toMatch(/[\\/]archive\.zip$/);
  });

  it("reports a committed install as successful even if the refresh notification fails", async () => {
    const routes = createServiceRoutes({
      pluginService: { list: async () => ({ plugins: [], warnings: [] }), setEnabled: vi.fn(),
        installArchive: async () => ({ message: "Installed plugin 'dev.example'." }) },
      pluginInstallLifecycle: { onAdded: () => { throw new Error("notification failed"); } },
      control: createPluginControl(),
    });
    const response = await routes.request("/plugins/archive/install", archiveUpload({ expectedArchiveDigest: "digest", approvedPermissions: [] }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: expect.stringContaining("/reload-plugins") });
  });
});

describe("skill management routes", () => {
  it("lists and deletes skills without closing runtimes", async () => {
    const snapshot = { skills: [], projects: [], warnings: [] };
    const list = vi.fn(async () => snapshot);
    const remove = vi.fn(async () => snapshot);
    const release = vi.fn();
    const closeAllRuntimes = vi.fn(async () => {});
    const routes = createServiceRoutes({
      skillService: { list, remove },
      control: {
        acquireGlobalMutation: vi.fn(() => ({ release })),
        closeAllRuntimes,
        closeRuntimesForCwd: vi.fn(async () => {}),
        runtimeInspectionAvailable: false,
        inspectRuntimeHooks: vi.fn(async () => []),
        sessionExists: vi.fn(() => false),
      },
    });

    expect((await routes.request("/skills")).status).toBe(200);
    const removed = await routes.request("/skills/skill_a", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedContent: "current" }),
    });

    expect(removed.status).toBe(200);
    expect(list).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith({
      id: "skill_a",
      expectedContent: "current",
    });
    expect(closeAllRuntimes).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("blocks skill deletion while a global mutation is unavailable", async () => {
    const remove = vi.fn();
    const routes = createServiceRoutes({
      skillService: {
        list: async () => ({ skills: [], projects: [], warnings: [] }),
        remove,
      },
      control: {
        acquireGlobalMutation: vi.fn(() => undefined),
        closeAllRuntimes: vi.fn(async () => {}),
        closeRuntimesForCwd: vi.fn(async () => {}),
        runtimeInspectionAvailable: false,
        inspectRuntimeHooks: vi.fn(async () => []),
        sessionExists: vi.fn(() => false),
      },
    });

    expect(
      (
        await routes.request("/skills/a", {
          method: "DELETE",
          body: JSON.stringify({ expectedContent: "x" }),
        })
      ).status,
    ).toBe(409);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("GET /context/usage", () => {
  it("forwards cwd, sessionId, refresh, and previous window to ContextService.usage", async () => {
    const usage = vi.fn(async () => ({
      snapshot: { source: "static_only", tips: [] },
      report: "usage-report",
    }));
    const routes = createUsageRoutes(usage);

    const response = await routes.request(
      "/context/usage?cwd=C%3A%2Fworkspace&sessionId=s1&refresh=true&previousContextWindow=200000",
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      snapshot: { source: "static_only", tips: [] },
      report: "usage-report",
    });
    expect(usage).toHaveBeenCalledWith({
      cwd: "C:/workspace",
      sessionId: "s1",
      refresh: true,
      previousContextWindow: 200_000,
    });
  });

  it("returns snapshot and report from ContextService.usage", async () => {
    const usage = vi.fn(async () => ({
      snapshot: {
        model: "m",
        contextWindow: 1000,
        estimatedInputTokens: 10,
        percentFull: 0.01,
        estimator: "heuristic_v1" as const,
        buckets: [],
        tips: [],
        computedAt: "2026-09-05T00:00:00.000Z",
        source: "static_only" as const,
      },
      report: "USAGE REPORT",
    }));
    const routes = createUsageRoutes(usage);

    const response = await routes.request(
      "/context/usage?cwd=/tmp/project&sessionId=s1&refresh=true",
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.report).toBe("USAGE REPORT");
    expect(body.snapshot.source).toBe("static_only");
    expect(usage).toHaveBeenCalledWith({
      cwd: "/tmp/project",
      sessionId: "s1",
      refresh: true,
    });
  });

  it("requires cwd", async () => {
    const routes = createUsageRoutes(
      vi.fn(async () => ({ snapshot: {} as never, report: "" })),
    );
    const response = await routes.request("/context/usage");
    expect(response.status).toBe(400);
  });
});
