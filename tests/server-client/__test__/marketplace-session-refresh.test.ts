import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { VykorClient } from "@rzx/client";
import { ModelRequestFailure } from "@vykor/agent-contracts";
import { createDefaultNodeAgent, NativeToolHost } from "@vykor/agent-runtime";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { MarketplaceRepository } from "@vykor/plugin-sources";
import { installedPluginKey, readInstalledPluginStore } from "@vykor/plugins";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";
import { createDefaultPluginService } from "../../../packages/server/src/application/default-services/extensions/plugin-service.js";
import { createMarketplaceService } from "../../../packages/server/src/application/default-services/extensions/marketplace-service.js";
import { createDefaultModelService } from "../../../packages/server/src/application/default-services/models/model-service.js";
import { openDesktopDocument } from "../../../packages/server/src/http/__test__/desktop-document-fixture.js";
import { zipPluginFixture } from "../../../packages/server/test-helpers/plugin-archive-fixture.js";
import { DesktopPluginAppService } from "../../../apps/desktop/src/main/features/plugin-apps/plugin-app-service.js";
import { PluginAppDocumentStore } from "../../../apps/desktop/src/main/features/plugin-apps/document-store.js";

const writeFault = vi.hoisted(() => ({ path: "", hits: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, async rename(...args: Parameters<typeof fs.rename>) {
    if (String(args[1]) === writeFault.path) {
      writeFault.path = "";
      writeFault.hits++;
      throw Object.assign(new Error("Fixture installed store write denied"), { code: "EACCES" });
    }
    return fs.rename(...args);
  } };
});

function plugin(name: string, toolName: string, version = "1.0.0") {
  const id = "audit." + name;
  const uri = `ui://${id}/panel.html`;
  const archive = zipPluginFixture({
    ".vykor-plugin/plugin.json": JSON.stringify({
      schemaVersion: 1, id, name, version,
      components: { desktop: "./ui/desktop.json", tools: ["./tools/index.mjs"] },
    }),
    "ui/desktop.json": JSON.stringify({
      schemaVersion: 1,
      slots: { "tools.panel": [{
        id: "panel", title: name, html: "./ui/index.html",
        mcpApp: { tools: [{ tool: toolName, visibility: ["model", "app"], showResult: true }] },
      }] },
    }),
    "ui/index.html": "<!doctype html><p>" + id + "</p>",
    "tools/index.mjs": [
      "export function registerTools() { return [{ name: " + JSON.stringify(toolName) + ",",
      "description: 'Test tool', inputSchema: { type: 'object', properties: {} },",
      "invoke() { return { content: [{ type: 'text', text: " + JSON.stringify(id) + " }] }; }",
      "}]; }",
    ].join("\n"),
  });
  return {
    id, archive, uri, toolName, version,
    entry: {
      id, name, version, category: "productivity", componentTypes: ["tools", "apps"],
      requires: { host: ">=1.2.20" },
      artifact: {
        url: "https://plugins.example/" + name + ".zip", size: archive.length,
        sha256: createHash("sha256").update(archive).digest("hex"),
      },
      source: { repository: "https://github.com/example/plugins", commit: "a".repeat(40), path: name },
    },
  };
}

it.each(["app recovery", "unconfirmed shutdown"] as const)("keeps marketplace replacement in order during %s", async (scenario) => {
  const cwd = await mkdtemp(join(tmpdir(), "vykor-market-session-"));
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  vi.stubEnv("VYKOR_CONFIG_DIR", join(cwd, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(cwd, "data"));
  const old = plugin("old", "AuditOld"), alpha = plugin("alpha", "AuditAlpha"), beta = plugin("beta", "AuditBeta");
  const oldUpdate = plugin("old", "AuditOldUpdated", "2.0.0");
  const marketPlugins = [alpha, beta, oldUpdate];
  const feedUrl = "https://plugins.example/marketplace.json";
  const feed = Buffer.from(JSON.stringify({
    schemaVersion: 1, id: "audit", name: "Audit", owner: { name: "Audit" },
    plugins: marketPlugins.map(item => item.entry),
  }));
  const repository = new MarketplaceRepository({
    directory: join(cwd, "sources"),
    async request(url) {
      const asset = marketPlugins.find(item => item.entry.artifact.url === url.href);
      if (asset || url.href === feedUrl)
        return { status: 200, headers: {}, body: Readable.from([asset?.archive ?? feed]) };
      return { status: 404, headers: {}, body: Readable.from([]) };
    },
  });
  const model = "fixture";
  const settings = {
    apiFormat: "openai" as const, provider: model, model, maxTurns: 4,
    customProviders: [{ id: model, displayName: "Fixture", apiFormat: "openai" as const,
      baseUrl: "http://127.0.0.1:1/v1", models: [{ id: model, displayName: "Fixture" }] }],
    permission: { mode: "full_access" as const }, sandbox: { enabled: false }, memory: { enabled: false },
  };
  const token = "market-test", origin = "http://127.0.0.1:44100";
  const continuePreparing = Promise.withResolvers<void>();
  const finishWorkflow = Promise.withResolvers<void>();
  const workflowStarted = Promise.withResolvers<void>();
  const continueStop = Promise.withResolvers<void>();
  const continueFirstRefresh = Promise.withResolvers<void>();
  const workflowId = "market-detached-workflow";
  let holdPreparation = false;
  let createdAgents = 0;
  let refreshedAgents = 0;
  let failInstalledWrite = false;
  const stoppedPlugins: string[] = [];
  const requests = new Map<string, string[][]>();
  const originalStart = NativeToolHost.prototype.start;
  const originalStop = NativeToolHost.prototype.stop;
  const nativeHosts: NativeToolHost[] = [];
  const childOf = (host: NativeToolHost) => Reflect.get(host, "child") as ChildProcess;
  let unconfirmedHost: NativeToolHost | undefined;
  let oldChild: ChildProcess | undefined;
  const start = vi.spyOn(NativeToolHost.prototype, "start").mockImplementation(async function (this: NativeToolHost) {
    if (this.plugin.manifest.id === old.id && this.plugin.manifest.version === oldUpdate.version && oldChild)
      expect(oldChild.exitCode !== null || oldChild.signalCode !== null).toBe(true);
    const registrations = await originalStart.call(this);
    if (this.plugin.manifest.id === old.id) nativeHosts.push(this);
    return registrations;
  });
  const stop = vi.spyOn(NativeToolHost.prototype, "stop").mockImplementation(function (this: NativeToolHost) {
    if (this === unconfirmedHost) return Promise.reject(new Error("Fixture could not confirm Native backend exit"));
    return originalStop.call(this);
  });
  const server = new VykorHttpServer({
    token, allowedOrigins: [origin], storePath: join(cwd, "sessions.db"), settings, logger() {},
    services: {
      plugin: { ...createDefaultPluginService({ current: settings }),
        marketplace: createMarketplaceService({ repository, hostVersion: "1.2.35" }) },
      model: createDefaultModelService({ current: settings }),
    },
    async createAgent({ options }) {
      createdAgents++;
      const agent = await createDefaultNodeAgent({
        ...options, approvalMode: "full_access",
        capabilityOverrides: { ...options.capabilityOverrides, terminal: false, memory: false },
        client: { async *streamMessage(params) {
          const last = params.messages.at(-1);
          const lastText = JSON.stringify(last?.content ?? "");
          if (last?.type === "user" && lastText.includes("fail-market-model")) {
            throw new ModelRequestFailure("Fixture provider rejected the request", { kind: "invalid_request", phase: "request", retryable: false });
          }
          if (last?.type === "user" && lastText.includes("wait-for-market-installs")) {
            const signal = params.abortSignal!;
            const aborted = Promise.withResolvers<void>();
            const onAbort = () => aborted.resolve();
            signal.addEventListener("abort", onAbort, { once: true });
            workflowStarted.resolve();
            try {
              signal.throwIfAborted();
              await Promise.race([finishWorkflow.promise, aborted.promise]);
              signal.throwIfAborted();
            } finally {
              signal.removeEventListener("abort", onAbort);
            }
          }
          if (last?.type === "user" && lastText.includes("start-market-workflow")) {
            yield { type: "tool_use_start", toolUse: {
              type: "tool_use", id: "market-workflow", name: "Workflow", input: {
                mode: "parallel", runId: workflowId, tasks: [{ id: "step", prompt: "wait-for-market-installs" }],
              },
            } };
            yield { type: "complete", stopReason: "tool_use" };
            return;
          }
          const user = params.messages.findLast(message => message.type === "user");
          const [, label, wanted] = /turn:([a-z-]+) tool:(Audit\w+)/.exec(JSON.stringify(user?.content ?? "")) ?? [];
          if (label && wanted) {
            const shown = (params.tools ?? []).map(tool => tool.name).filter(name => name.startsWith("Audit"));
            const seen = requests.get(label) ?? [];
            requests.set(label, [...seen, shown]);
            if (!seen.length && shown.includes(wanted)) {
              yield { type: "tool_use_start", toolUse: { type: "tool_use", id: label, name: wanted, input: {} } };
              yield { type: "complete", stopReason: "tool_use" };
              return;
            }
          }
          yield { type: "text_delta", delta: "done" };
          yield { type: "complete", stopReason: "end_turn" };
        } },
      });
      const host = {
        ...agent.host,
        plugins: {
          ...agent.host.plugins,
          async refreshInstalledPlugins() {
            refreshedAgents++;
            if (scenario === "app recovery" && refreshedAgents === 1)
              await continueFirstRefresh.promise;
            return agent.host.plugins.refreshInstalledPlugins!();
          },
          async stopInstalledPlugin(pluginId: string, scoped?: boolean) {
            stoppedPlugins.push(pluginId);
            await continueStop.promise;
            await agent.host.plugins.stopInstalledPlugin!(pluginId, scoped);
            if (failInstalledWrite) {
              failInstalledWrite = false;
              writeFault.path = getInstalledPluginStorePath();
            }
          },
          async validatePluginScope(...args: Parameters<NonNullable<typeof agent.host.plugins.validatePluginScope>>) {
            if (holdPreparation) {
              holdPreparation = false;
              await continuePreparing.promise;
            }
            return agent.host.plugins.validatePluginScope?.(...args);
          },
        },
      };
      return { agent, host };
    },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  let appService: DesktopPluginAppService | undefined;
  try {
    const { url } = await server.listen({ host: "127.0.0.1", port: 0 });
    const client = new VykorClient({ baseUrl: url, token });
    const { project } = await client.projects.inspect({ path: cwd });
    document = await openDesktopDocument(url, token, origin, [project.id]);
    const desktopHeaders = document.headers;
    const desktop = new VykorClient({ baseUrl: url, token, fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(desktopHeaders)) headers.set(key, value);
      return fetch(input, { ...init, headers });
    } });
    const ownerToken = {};
    const trustedUrl = "file:///trusted.html";
    const owner = Object.assign(new EventEmitter(), { id: 42, isDestroyed: () => false, getURL: () => trustedUrl });
    const appDocuments = new PluginAppDocumentStore();
    appService = new DesktopPluginAppService({
      documents: appDocuments, getClient: async () => client, getOwnerSessionToken: () => ownerToken,
    });
    appService.registerOwner(owner as never, trustedUrl);
    const archive = new File([new Uint8Array(old.archive)], "old.zip");
    const preview = await desktop.plugins.previewArchive({ cwd, archive });
    await desktop.plugins.installArchive({
      cwd, archive, expectedArchiveDigest: preview.archiveDigest, approvedPermissions: preview.requestedPermissions,
    });

    const sessionID = "ordinary-" + randomUUID();
    await desktop.session.create({ sessionID, projectId: project.id, location: "current", model });
    const prompt = (label: string, wanted: typeof old, explicit = false) => desktop.session.prompt({
      sessionID,
      items: [{ type: "text", text: "turn:" + label + " tool:" + wanted.toolName },
        ...(explicit ? [{ type: "capability" as const, kind: "plugin" as const, pluginId: wanted.id, displayName: wanted.id }] : [])],
    });
    const toolResult = async (label: string, receipt: Awaited<ReturnType<typeof prompt>>, wanted: typeof old) => {
      await server.application.runControl.waitForRuns([receipt.runID!]);
      const state = await client.sessions.getState(sessionID);
      const run = state.runs.find(run => run.id === receipt.runID);
      expect(run?.status, label + ": " + (run?.error ?? "")).toBe("completed");
      expect(state.parts.find(part => part.toolUseId === label)).toMatchObject({
        isError: false, output: { content: [{ type: "text", text: wanted.id }] },
      });
    };
    const catalog = async () => (await desktop.pluginApps.catalog({ sessionId: sessionID })).backends.map(backend => backend.pluginId);
    const open = (wanted: typeof old) => client.pluginApps.open({ sessionId: sessionID, pluginId: wanted.id, surfaceId: "panel" });
    const html = (opened: Awaited<ReturnType<typeof open>>, wanted: typeof old) =>
      client.pluginApps.readResource({ source: opened.source, lease: opened.lease, uri: wanted.uri });
    const mount = async (wanted: typeof old, frameTreeNodeId: number) => {
      const { mountId, url } = await appService!.open(owner.id, { sessionId: sessionID, pluginId: wanted.id, surfaceId: "panel" });
      appDocuments.authorizeRequest({ ownerId: owner.id, url, resourceType: "subFrame", method: "GET", frameTreeNodeId, parentFrameTreeNodeId: 1, mainFrameTreeNodeId: 1 });
      expect(appDocuments.respond(new Request(url)).status).toBe(200);
      return mountId;
    };

    const sources = await desktop.plugins.marketplaceAddSource({ url: feedUrl });
    const sourceId = sources.sources.find(source => source.url === feedUrl)!.id;
    const marketInstall = async (item: typeof old, allowSourceChange: boolean) => {
      const preview = await desktop.plugins.marketplacePreview({ cwd, sourceId, pluginId: item.id, version: item.version });
      const input = { cwd, candidateId: preview.candidateId, operationId: randomUUID(), approvedPermissions: preview.requestedPermissions, allowSourceChange };
      return { input, approval: await desktop.plugins.marketplaceInstall(input) };
    };
    const install = async (item: typeof old, allowSourceChange = false) => {
      const { input, approval } = await marketInstall(item, allowSourceChange);
      expect(approval).toMatchObject({ status: "installed", pluginId: item.id });
      expect((await desktop.plugins.list({ cwd })).plugins.find(info => info.identity.id === item.id))
        .toMatchObject({ enabled: true, provenance: { sourceId } });
      return { input, approval };
    };

    await toolResult("warm", await prompt("warm", old), old);
    const installedOld = async () => (await readInstalledPluginStore(getInstalledPluginStorePath())).plugins[installedPluginKey({ id: old.id, scope: "user" })];
    const original = await installedOld();
    expect(original).toMatchObject({ currentVersion: old.version });

    if (scenario === "unconfirmed shutdown") {
      expect(nativeHosts).toHaveLength(1);
      unconfirmedHost = nativeHosts[0]!;
      oldChild = childOf(unconfirmedHost);
      expect(oldChild.pid).toBeDefined();
      continueStop.resolve();

      const failedStop = await marketInstall(oldUpdate, true);
      expect(failedStop.approval).toMatchObject({ status: "failed", message: expect.stringContaining("could not confirm") });
      await expect(client.providers.refreshModels()).rejects.toMatchObject({ status: 500 });
      const retry = await marketInstall(oldUpdate, true);
      expect(retry.approval).toMatchObject({ status: "failed", message: expect.stringContaining("could not confirm") });
      expect(await installedOld()).toEqual(original);
      expect(oldChild.exitCode).toBeNull();
      expect(oldChild.signalCode).toBeNull();
      expect(createdAgents).toBe(1);
      expect(nativeHosts).toHaveLength(1);

      unconfirmedHost = undefined;
      const replaced = await install(oldUpdate, true);
      expect((await open(oldUpdate)).app.pluginVersion).toBe(oldUpdate.version);
      await toolResult("updated-after-confirmed-exit", await prompt("updated-after-confirmed-exit", oldUpdate), oldUpdate);
      const updates = nativeHosts.filter(host => host.plugin.manifest.version === oldUpdate.version);
      expect(updates).toHaveLength(1);
      expect(childOf(updates[0]!).pid).not.toBe(oldChild.pid);
      expect(oldChild.exitCode !== null || oldChild.signalCode !== null).toBe(true);
      expect(await desktop.plugins.marketplaceInstall(replaced.input)).toEqual(replaced.approval);
      return;
    }

    const workflows = server.application.workflows;
    const workflowRun = await desktop.session.prompt({ sessionID, items: [{ type: "text", text: "start-market-workflow" }] });
    await server.application.runControl.waitForRuns([workflowRun.runID!]);
    let childStarted = false;
    void workflowStarted.promise.then(() => { childStarted = true; });
    await vi.waitFor(() => expect(childStarted).toBe(true), { timeout: 10_000 });
    expect(workflows.load(workflowId)?.status).toBe("running");

    const appBeforeBusyUninstall = await open(old);
    holdPreparation = true;
    const running = await prompt("held", old);
    await vi.waitFor(() => expect(holdPreparation).toBe(false), { timeout: 10_000 });
    expect(server.application.runControl.activeRunId(sessionID)).toBe(running.runID);
    expect(requests.has("held")).toBe(false);
    const oldAppHtml = await html(appBeforeBusyUninstall, old);
    expect(oldAppHtml.contents[0]).toMatchObject({ text: expect.stringContaining(old.id) });
    await expect(desktop.plugins.uninstall(old.id, { cwd })).rejects.toMatchObject({ status: 409 });
    await expect(html(appBeforeBusyUninstall, old)).resolves.toEqual(oldAppHtml);
    await install(alpha);
    expect(await catalog()).toEqual([old.id]);
    await expect(open(alpha)).rejects.toMatchObject({ status: 404 });
    expect(refreshedAgents).toBe(0);
    const queued = await prompt("next-alpha", alpha);
    continuePreparing.resolve();
    await toolResult("held", running, old);
    expect(requests.get("held")).toEqual([["AuditOld"], ["AuditOld"]]);
    await server.application.runControl.waitForRuns([queued.runID!]);
    expect(server.store.runs.getRun(queued.runID!)?.status).toBe("completed");
    expect(requests.get("next-alpha")).toEqual([["AuditOld"]]);
    continueFirstRefresh.resolve();
    await vi.waitFor(async () => expect(await catalog()).toEqual([old.id, alpha.id]), { timeout: 10_000 });
    await toolResult("alpha-ready", await prompt("alpha-ready", alpha), alpha);
    expect(createdAgents).toBe(1);
    expect(refreshedAgents).toBe(1);
    expect(await catalog()).toEqual([old.id, alpha.id]);
    const alphaPage = await open(alpha);
    expect((await html(alphaPage, alpha)).contents[0]).toMatchObject({ text: expect.stringContaining(alpha.id) });
    const mountId = await mount(alpha, 43);
    const { requestId } = await appService.prepareTool(owner.id, { mountId, name: alpha.toolName, arguments: {} });
    const alphaAction = { mountId, requestId };

    const oldPage = await open(old);
    const busy = await marketInstall(oldUpdate, true);
    expect(busy.approval).toMatchObject({ status: "failed", code: "plugin_marketplace_plugin_in_use" });
    expect(await installedOld()).toEqual(original);
    expect(stoppedPlugins).toEqual([]);
    expect(await client.pluginApps.prepare(oldPage.source)).toMatchObject({ lease: oldPage.lease });
    await toolResult("after-busy-update", await prompt("after-busy-update", old), old);
    expect(refreshedAgents).toBe(1);

    const { input, approval } = await install(beta);
    await vi.waitFor(async () => expect(await catalog()).toEqual([old.id, alpha.id, beta.id]), { timeout: 10_000 });
    const betaPage = await open(beta);
    await toolResult("next-beta", await prompt("next-beta", beta), beta);
    expect((await html(alphaPage, alpha)).contents[0]).toMatchObject({ text: expect.stringContaining(alpha.id) });
    expect(await client.pluginApps.prepare(alphaPage.source)).toMatchObject({ lease: alphaPage.lease });
    expect(await appService.refresh(owner.id, { mountId })).toMatchObject({ online: true });
    const alphaInvocation = await appService.invokeTool(owner.id, alphaAction);
    if (!("receipt" in alphaInvocation)) throw new Error("Expected Alpha tool receipt");
    const { receipt } = alphaInvocation;
    await server.application.runControl.waitForRuns([receipt.runId]);
    expect(await appService.getAction(owner.id, alphaAction)).toMatchObject({
      receipt: { runId: receipt.runId, status: "completed", executionState: "completed" },
      result: { content: [{ type: "text", text: alpha.id }] },
    });
    expect(createdAgents).toBe(1);
    expect(refreshedAgents).toBe(2);
    expect(await desktop.plugins.marketplaceOperation(input.operationId)).toEqual(approval);
    expect(await desktop.plugins.marketplaceInstall(input)).toEqual(approval);
    expect(await catalog()).toEqual([old.id, alpha.id, beta.id]);
    expect(createdAgents).toBe(1);
    expect(refreshedAgents).toBe(2);
    expect((await html(betaPage, beta)).contents[0]).toMatchObject({ text: expect.stringContaining(beta.id) });

    const failed = await desktop.session.prompt({ sessionID, items: [{ type: "text", text: "fail-market-model" }] });
    await server.application.runControl.waitForRuns([failed.runID!]);
    expect(server.store.runs.getRun(failed.runID!)).toMatchObject({ status: "failed", error: "Fixture provider rejected the request" });
    expect(workflows.load(workflowId)?.status).toBe("running");
    expect(await client.pluginApps.prepare(betaPage.source)).toMatchObject({ lease: betaPage.lease });

    expect(workflows.load(workflowId)?.status).toBe("running");
    finishWorkflow.resolve();
    await vi.waitFor(() => expect(workflows.load(workflowId)?.status).toBe("completed"), { timeout: 10_000 });

    expect(await desktop.plugins.marketplaceInstall(busy.input)).toEqual(busy.approval);
    expect(await installedOld()).toEqual(original);
    const oldMountId = await mount(old, 44);
    const preparedWhileIdle = await appService.prepareTool(owner.id, { mountId, name: alpha.toolName, arguments: {} });
    const maintenanceAction = { mountId, requestId: preparedWhileIdle.requestId };
    failInstalledWrite = true;
    const replacing = marketInstall(oldUpdate, true);
    void replacing.catch(() => {});
    await vi.waitFor(() => expect(stoppedPlugins).toEqual([old.id]), { timeout: 10_000 });
    expect(await installedOld()).toEqual(original);
    expect(refreshedAgents).toBe(2);
    await expect(html(oldPage, old)).rejects.toMatchObject({ status: 409 });
    expect(await client.pluginApps.prepare(alphaPage.source)).toMatchObject({ lease: alphaPage.lease });
    await expect(appService.invokeTool(owner.id, maintenanceAction)).resolves.toEqual({
      code: "plugin_app_busy", notAccepted: true, requestId: maintenanceAction.requestId,
    });
    expect(appService.getBinding(owner.id, mountId).online).toBe(true);
    await expect(client.pluginApps.getAction({ source: alphaPage.source, requestId: maintenanceAction.requestId }))
      .rejects.toMatchObject({ status: 404 });
    const cold = server.store.sessions.create({ id: "cold-market-session", cwd, model });
    await client.pluginApps.catalog({ sessionId: cold.id }).catch(() => undefined);
    expect(createdAgents).toBe(1);
    continueStop.resolve();
    const rejected = await replacing;
    expect(rejected.approval).toMatchObject({ status: "failed", message: "Fixture installed store write denied" });
    expect(writeFault.hits).toBe(1);
    expect(await installedOld()).toEqual(original);
    expect(await desktop.plugins.marketplaceInstall(rejected.input)).toEqual(rejected.approval);
    expect(stoppedPlugins).toEqual([old.id]);
    await vi.waitFor(async () => {
      expect(await appService!.refresh(owner.id, { mountId: oldMountId })).toMatchObject({
        online: true, app: { pluginVersion: old.version }, availability: { canInvokeTools: true },
      });
    }, { timeout: 10_000 });
    const recoveredPage = appService.getBinding(owner.id, oldMountId).response;
    expect(recoveredPage.lease?.token).toBeDefined();
    expect(recoveredPage.lease?.token).not.toBe(oldPage.lease?.token);
    expect(createdAgents).toBe(1);
    const retried = await appService.invokeTool(owner.id, maintenanceAction);
    if (!("receipt" in retried)) throw new Error("Expected Alpha retry receipt after maintenance");
    await server.application.runControl.waitForRuns([retried.receipt.runId]);
    expect(await appService.getAction(owner.id, maintenanceAction)).toMatchObject({ receipt: { status: "completed" } });

    const replaced = await install(oldUpdate, true);
    expect(await installedOld()).toMatchObject({ currentVersion: oldUpdate.version });
    await expect(html(oldPage, old)).rejects.toMatchObject({ status: 409 });
    await expect(client.pluginApps.invoke({
      source: oldPage.source, lease: oldPage.lease!, requestId: "before-old-update",
      expectedRevision: oldPage.app.controlRevision, toolName: old.toolName, args: {},
    })).rejects.toMatchObject({ status: 409 });
    expect(await client.pluginApps.prepare(alphaPage.source)).toMatchObject({ lease: alphaPage.lease });

    const updatedPage = await vi.waitFor(async () => {
      const page = await open(oldUpdate);
      expect(page).toMatchObject({ app: { pluginVersion: oldUpdate.version }, availability: { canInvokeTools: true } });
      return page;
    }, { timeout: 10_000 });
    await toolResult("updated-old", await prompt("updated-old", oldUpdate), oldUpdate);
    expect(requests.get("updated-old")?.flat()).not.toContain(old.toolName);
    expect(createdAgents).toBe(1);
    expect(refreshedAgents).toBe(4);
    expect(await desktop.plugins.marketplaceInstall(replaced.input)).toEqual(replaced.approval);
    expect(await catalog()).toEqual([old.id, alpha.id, beta.id]);
    expect(stoppedPlugins).toEqual([old.id, old.id]);
    expect(refreshedAgents).toBe(4);

    await toolResult("pin-old", await prompt("pin-old", oldUpdate, true), oldUpdate);
    expect(requests.get("pin-old")).toEqual([[oldUpdate.toolName], [oldUpdate.toolName]]);
    await desktop.plugins.uninstall(old.id, { cwd });
    await expect(html(updatedPage, oldUpdate)).rejects.toMatchObject({ status: 409 });
    await expect(html(alphaPage, alpha)).resolves.toMatchObject({
      contents: [expect.objectContaining({ text: expect.stringContaining(alpha.id) })],
    });
    await expect(prompt("missing-old", oldUpdate, true)).rejects.toMatchObject({ status: 409 });
    expect(await catalog()).toEqual([alpha.id, beta.id]);
    await toolResult("after-uninstall", await prompt("after-uninstall", beta), beta);

    const disabled = await desktop.session.configure({ sessionID, clearActivePlugin: true, pluginAutoSelectionEnabled: false });
    expect(disabled.metadata).toMatchObject({ runtime: { pluginAutoSelectionEnabled: false } });
    const plain = await prompt("auto-off", beta);
    await server.application.runControl.waitForRuns([plain.runID!]);
    expect(requests.get("auto-off")).toEqual([[]]);
    await desktop.session.configure({ sessionID, clearActivePlugin: true });
    await toolResult("auto-restored", await prompt("auto-restored", beta), beta);
  } finally {
    continuePreparing.resolve();
    finishWorkflow.resolve();
    continueStop.resolve();
    continueFirstRefresh.resolve();
    writeFault.path = "";
    stop.mockRestore();
    start.mockRestore();
    if (unconfirmedHost) await originalStop.call(unconfirmedHost);
    appService?.dispose();
    await document?.close();
    await server.close();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
}, 120_000);
