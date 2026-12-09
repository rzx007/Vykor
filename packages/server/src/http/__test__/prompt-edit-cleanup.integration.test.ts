import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StreamingMessageClient } from "@vykor/agent-contracts";
import { createDefaultNodeAgent, type NodeAgentHost } from "@vykor/agent-runtime";
import { getInstalledPluginStorePath, type Settings } from "@vykor/host-config";
import { McpClientManager } from "@vykor/mcp";
import { readInstalledPluginStore, updateInstalledPluginStore } from "@vykor/plugins";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { createDefaultPluginService } from "../../application/default-services/extensions/plugin-service.js";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

it.each(["earlier retirement", "edit"] as const)("edits after switching models without waiting for plugin cleanup during %s", async when => {
  const root = await mkdtemp(join(tmpdir(), "vykor-edit-cleanup-"));
  const cwd = join(root, "project");
  const token = "edit-cleanup-test";
  const sessionId = randomUUID();
  const provider = "test-gateway";
  const oldModel = "old-model";
  const newModel = "new-model";
  const settings: Settings = {
    model: oldModel, provider, apiFormat: "openai", maxTurns: 2, permission: { mode: "ask" },
    plugins: { enabled: true }, memory: { enabled: false }, sandbox: { enabled: false },
    customProviders: [{ id: provider, displayName: "Fixture", baseUrl: "https://gateway.invalid/v1", apiFormat: "openai",
      models: [{ id: oldModel, displayName: "Old" }, { id: newModel, displayName: "New" }] }],
  };
  const cleanupError = new Error("Plugin backend exit was not confirmed");
  let exitConfirmed = false;
  let agentCount = 0;
  let latestHost: NodeAgentHost | undefined;
  let closeFailed = false;
  let exitAttempts = 0;
  let originalBackend: McpClientManager | undefined;
  const disconnectAll = McpClientManager.prototype.disconnectAll;
  const disconnect = vi.spyOn(McpClientManager.prototype, "disconnectAll").mockImplementation(async function (this: McpClientManager) {
    originalBackend ??= this;
    if (this === originalBackend) {
      exitAttempts++;
      if (!exitConfirmed) {
        closeFailed = true;
        throw cleanupError;
      }
    }
    await disconnectAll.call(this);
  });
  const requests: Array<{ model: string; messages: string }> = [];
  const client: StreamingMessageClient = {
    async *streamMessage(params) {
      requests.push({ model: params.model, messages: JSON.stringify(params.messages) });
      if (params.model === oldModel && when === "earlier retirement") throw new Error("Requested model is unavailable");
      yield { type: "text_delta", delta: "Finished with " + params.model };
      yield { type: "complete", stopReason: "end_turn" };
    },
  };
  const config = join(root, "config");
  await mkdir(config);
  await mkdir(cwd);
  vi.stubEnv("VYKOR_CONFIG_DIR", config);
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  const server = new VykorHttpServer({
    token, settings, storePath: join(root, "sessions.db"), deferBackgroundActivation: true, logger: () => {},
    services: {
      plugin: createDefaultPluginService({ current: settings }),
      model: { list: async () => [{ name: provider, displayName: "Fixture", models: [oldModel, newModel]
        .map(id => ({ id, label: id, provider: "Fixture", providerName: provider })) }] },
    },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({ ...options, client });
      agentCount++;
      latestHost = agent.host;
      return { agent, host: agent.host };
    },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const { url } = await server.listen();
    const pluginId = "fixture.plugin";
    const sourcePath = join(root, "plugin");
    await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
    await mkdir(join(sourcePath, "tools"));
    await writeFile(join(sourcePath, "tools", "main.mjs"), "export function registerTools() { return []; }");
    const writeManifest = (version: string) => writeFile(join(sourcePath, ".vykor-plugin", "plugin.json"), JSON.stringify({
      schemaVersion: 1, id: pluginId, name: "fixture-plugin", version, components: { tools: ["./tools/main.mjs"] },
    }));
    const pluginRequest = (path: string, method: string, body: object) => server.app.request(path, {
      method, body: JSON.stringify({ cwd, ...body }), headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      },
    });
    const install = () => pluginRequest("/plugins/install-local", "POST", { sourcePath, scope: "user", approvedPermissions: [] });
    const uninstall = () => pluginRequest(`/plugins/${pluginId}`, "DELETE", {});
    const installedVersion = async () => Object.values((await readInstalledPluginStore(getInstalledPluginStorePath())).plugins)
      .find(plugin => plugin.id === pluginId)?.currentVersion;
    await writeManifest("1.0.0");
    const installed = await install();
    expect(installed.status, await installed.text()).toBe(200);
    expect(await installedVersion()).toBe("1.0.0");
    const project = await server.application.projects.inspect(cwd);
    server.store.sessions.create({ id: sessionId, projectId: project.id, cwd, model: oldModel,
      metadata: { runtime: { provider, model: oldModel } } });
    document = await openDesktopDocument(url, token, "vykor-desktop://app", [project.id]);
    const libraryID = server.store.libraryId;
    const post = (operation: string, body: object) => server.app.request(`/sessions/${sessionId}/${operation}`, {
      method: "POST", body: JSON.stringify({ ...body, libraryID }), headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), ...document!.headers,
      },
    });
    const submitted = await post("prompts", { id: "ordinary-" + randomUUID(), items: [{ type: "text", text: "original text" }] });
    const first = await submitted.json() as { runID: string };
    expect(submitted.status, JSON.stringify(first)).toBe(202);
    await vi.waitFor(() => expect(server.application.runControl.hasWork(sessionId)).toBe(false), { timeout: 10_000 });
    const firstRun = server.store.runs.getRun(first.runID);
    expect(firstRun?.status, firstRun?.error).toBe(when === "earlier retirement" ? "failed" : "completed");
    expect(requests[0]?.model, firstRun?.error).toBe(oldModel);
    if (when === "earlier retirement" && !closeFailed)
      await expect(server.application.control.closeRuntimesForCwd(cwd)).rejects.toBe(cleanupError);
    expect(closeFailed).toBe(when === "earlier retirement");

    const configured = await post("configuration", { provider, model: newModel });
    expect(configured.status, await configured.text()).toBe(200);
    const source = server.store.conversations.listMessages(sessionId).find(message => message.role === "user")!;
    const edited = await post("prompts/latest/edit", {
      id: randomUUID(), sourceMessageId: source.id, items: [{ type: "text", text: "replacement text" }],
    });
    const receipt = await edited.json() as { run: { id: string } };
    expect(edited.status, JSON.stringify(receipt)).toBe(202);
    expect(closeFailed).toBe(when === "earlier retirement");
    await expect(server.application.runControl.awaitRun(sessionId, receipt.run.id, { timeoutMs: 10_000 }))
      .resolves.toMatchObject({ status: "completed" });
    await vi.waitFor(() => expect(server.application.runControl.hasWork(sessionId)).toBe(false), { timeout: 10_000 });
    expect(requests.at(-1)).toMatchObject({ model: newModel, messages: expect.stringContaining("replacement text") });
    expect(requests.at(-1)?.messages).not.toContain("original text");
    expect(agentCount).toBe(when === "earlier retirement" ? 2 : 1);
    if (when === "edit") return;

    const attemptsBeforeUninstall = exitAttempts;
    const blockedUninstall = await uninstall();
    expect(blockedUninstall.ok, await blockedUninstall.text()).toBe(false);
    expect(exitAttempts).toBeGreaterThan(attemptsBeforeUninstall);
    expect(await installedVersion()).toBe("1.0.0");

    // Version 1.2.36 could delete the record while a backend was still running.
    await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
      for (const [key, plugin] of Object.entries(store.plugins)) {
        if (plugin.id === pluginId) delete store.plugins[key];
      }
    });
    await writeManifest("2.0.0");
    const attemptsBeforeInstall = exitAttempts;
    const blockedInstall = await install();
    expect(blockedInstall.ok, await blockedInstall.text()).toBe(false);
    expect(exitAttempts).toBeGreaterThan(attemptsBeforeInstall);
    expect(await installedVersion()).toBeUndefined();

    const session = server.store.sessions.get(sessionId)!;
    server.store.sessions.update(sessionId, { metadata: { ...session.metadata, activePluginId: pluginId } });
    const continued = await post("prompts", { id: "ordinary-" + randomUUID(), items: [{ type: "text", text: "continue after maintenance failed" }] });
    const continuedRun = await continued.json() as { runID: string };
    expect(continued.status, JSON.stringify(continuedRun)).toBe(202);
    await expect(server.application.runControl.awaitRun(sessionId, continuedRun.runID, { timeoutMs: 10_000 }))
      .resolves.toMatchObject({ status: "completed" });
    expect(server.store.runs.getRun(continuedRun.runID)?.metadata.pluginId).toBeNull();
    await vi.waitFor(() => expect(server.application.runControl.hasWork(sessionId)).toBe(false), { timeout: 10_000 });

    exitConfirmed = true;
    const reinstalled = await install();
    expect(reinstalled.status, await reinstalled.text()).toBe(200);
    expect(await installedVersion()).toBe("2.0.0");
    await vi.waitFor(() => expect(latestHost?.plugins.getPluginCandidates()).toContainEqual(
      expect.objectContaining({ pluginId, version: "2.0.0" }),
    ), { timeout: 10_000 });
    const uninstalled = await uninstall();
    expect(uninstalled.status, await uninstalled.text()).toBe(200);
    expect(await installedVersion()).toBeUndefined();
  } finally {
    exitConfirmed = true;
    try { await document?.close(); await server.close(); }
    finally { disconnect.mockRestore(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  }
}, 30_000);

it("keeps the same Agent through failed plugin refreshes, normal replies and an edit with refresh pending", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-warm-plugin-refresh-"));
  const cwd = join(root, "project");
  const token = "warm-refresh-test";
  const provider = "test-gateway";
  const model = "test-model";
  const settings: Settings = {
    model, provider, apiFormat: "openai", maxTurns: 2, permission: { mode: "ask" },
    memory: { enabled: false }, sandbox: { enabled: false },
    customProviders: [{ id: provider, displayName: "Fixture", baseUrl: "https://gateway.invalid/v1", apiFormat: "openai",
      models: [{ id: model, displayName: "Test" }] }],
  };
  const sourcePath = join(root, "plugin");
  await mkdir(cwd);
  await mkdir(join(root, "config"));
  await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
  await mkdir(join(sourcePath, "skills", "optional"), { recursive: true });
  await writeFile(join(sourcePath, ".vykor-plugin", "plugin.json"), JSON.stringify({
    schemaVersion: 1, id: "fixture.optional", name: "optional", version: "1.0.0", components: { skills: ["./skills/optional"] },
  }));
  await writeFile(join(sourcePath, "skills", "optional", "SKILL.md"), "---\nname: optional\ndescription: Optional fixture skill\n---\nOptional.\n");
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  const plugin = createDefaultPluginService({ current: settings });
  const refreshError = new Error("unrelated plugin refresh failed");
  const refresh = vi.fn<NonNullable<NodeAgentHost["plugins"]["refreshInstalledPlugins"]>>(async () => { throw refreshError; });
  let warmPlugins: NodeAgentHost["plugins"];
  let agentCount = 0;
  let replies = 0;
  const modelInputs: string[] = [];
  const ordinaryReplyStarted = Promise.withResolvers<void>();
  const finishOrdinaryReply = Promise.withResolvers<void>();
  const refreshStarted = Promise.withResolvers<void>();
  const finishRefresh = Promise.withResolvers<void>();
  const server = new VykorHttpServer({
    token, settings, storePath: join(root, "sessions.db"), deferBackgroundActivation: true, logger: () => {},
    services: { plugin },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({ ...options, client: { async *streamMessage(params) {
        const messages = JSON.stringify(params.messages);
        modelInputs.push(messages);
        if (messages.includes("Hold the unrelated reply")) {
          ordinaryReplyStarted.resolve();
          await finishOrdinaryReply.promise;
        }
        yield { type: "text_delta", delta: `Model reply ${++replies}` };
        yield { type: "complete", stopReason: "end_turn" };
      } } });
      agentCount++;
      warmPlugins = agent.host.plugins;
      return { agent, host: { ...agent.host, plugins: { ...agent.host.plugins, refreshInstalledPlugins: refresh } } };
    },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(cwd);
    const session = server.store.sessions.create({ id: randomUUID(), projectId: project.id, cwd, model,
      metadata: { runtime: { provider, model } } });
    document = await openDesktopDocument(url, token, "vykor-desktop://app", [project.id]);
    const post = (path: string, body: object) => server.app.request(`/sessions/${session.id}/${path}`, {
      method: "POST", body: JSON.stringify({ libraryID: server.store.libraryId, ...body }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), ...document!.headers },
    });
    const submit = async (message: string) => {
      const response = await post("prompts", { id: "ordinary-" + randomUUID(), items: [{ type: "text", text: message }] });
      const receipt = await response.json() as { runID: string };
      expect(response.status, JSON.stringify(receipt)).toBe(202);
      return receipt.runID;
    };
    const finish = async (runId: string) => {
      await expect(server.application.runControl.awaitRun(session.id, runId, { timeoutMs: 10_000 }))
        .resolves.toMatchObject({ status: "completed" });
      await vi.waitFor(() => expect(server.application.runControl.hasWork(session.id)).toBe(false));
      return runId;
    };
    const send = async (message: string) => finish(await submit(message));
    const install = () => server.app.request("/plugins/install-local", {
      method: "POST", body: JSON.stringify({ cwd, sourcePath, scope: "user", approvedPermissions: [] }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
    });
    await send("Warm up the Agent");
    const installed = await install();
    expect(installed.status, await installed.text()).toBe(200);

    await send("First ordinary message");
    await vi.waitFor(() => expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(2));
    refresh.mockImplementation(() => warmPlugins.refreshInstalledPlugins!());
    const second = await send("Second ordinary message");
    expect(server.store.runs.getRun(second)?.metadata.pluginSelection).toMatchObject({ pluginIds: [] });
    expect(agentCount).toBe(1);
    const assistantIds = new Set(server.store.conversations.listMessages(session.id)
      .filter(message => message.role === "assistant").map(message => message.id));
    const replies = server.store.conversations.listMessageParts(session.id)
      .filter(part => assistantIds.has(part.messageId) && part.type === "text").map(part => part.text);
    expect(replies).toEqual(["Model reply 1", "Model reply 2", "Model reply 3"]);

    await vi.waitFor(() => expect(warmPlugins.getPluginCandidates()).toContainEqual(expect.objectContaining({ pluginId: "fixture.optional" })));
    const next = await send("Message after the new capability is ready");
    expect(server.store.runs.getRun(next)?.metadata.pluginSelection).toMatchObject({ pluginIds: ["fixture.optional"] });
    expect(agentCount).toBe(1);

    server.store.sessions.update(session.id, { metadata: { runtime: { provider, model, pluginAutoSelectionEnabled: false } } });
    const ordinary = await submit("Hold the unrelated reply");
    await ordinaryReplyStarted.promise;
    expect(server.store.runs.getRun(ordinary)?.status).toBe("running");
    await writeFile(join(sourcePath, ".vykor-plugin", "plugin.json"), JSON.stringify({
      schemaVersion: 1, id: "fixture.optional", name: "optional", version: "2.0.0", components: { skills: ["./skills/optional"] },
    }));
    refresh.mockImplementationOnce(async () => {
      refreshStarted.resolve();
      await finishRefresh.promise;
      return warmPlugins.refreshInstalledPlugins!();
    });
    const replacement = await install();
    expect(replacement.status, await replacement.text()).toBe(200);
    expect(server.store.runs.getRun(ordinary)?.status).toBe("running");
    finishOrdinaryReply.resolve();
    await finish(ordinary);
    await refreshStarted.promise;
    const source = server.store.conversations.listMessages(session.id).filter(message => message.role === "user").at(-1)!;
    let edited: Response | undefined;
    const editRequest = post("prompts/latest/edit", { id: randomUUID(), sourceMessageId: source.id,
      items: [{ type: "text", text: "Replacement while plugin preparation is pending" }],
    }).then(response => { edited = response; });
    try {
      await vi.waitFor(() => expect(edited).toBeDefined(), { timeout: 5_000 });
      const receipt = await edited!.json() as { run: { id: string } };
      expect(edited!.status, JSON.stringify(receipt)).toBe(202);
      await finish(receipt.run.id);
      const latest = modelInputs.at(-1);
      expect(latest).toContain("Message after the new capability is ready");
      expect(latest).not.toContain("Hold the unrelated reply");
      expect(latest?.match(/Replacement while plugin preparation is pending/g)).toHaveLength(1);
    } finally {
      finishRefresh.resolve();
      await editRequest;
    }
    expect(agentCount).toBe(1);
  } finally {
    finishOrdinaryReply.resolve();
    finishRefresh.resolve();
    try { await document?.close(); await server.close(); }
    finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  }
}, 30_000);
