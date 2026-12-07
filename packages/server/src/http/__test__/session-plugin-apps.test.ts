import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as runtime from "@vykor/agent-runtime";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { pluginAppHarness } from "../../../test-helpers/plugin-app-harness.js";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { updateInstalledPluginStore } from "@vykor/plugins";
import { openDesktopDocument } from "./desktop-document-fixture.js";
const cleanups: Array<() => Promise<void>> = [];
it("reports model readiness for the original app without changing its grant", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const apps = h.client().pluginApps;
  await expect(apps.prepare(h.opened.source)).resolves.toMatchObject({ modelReady: true, availability: { canMessage: true } });

  h.store().sessions.update(h.session.id, { model: "missing", metadata: {
    ...h.session.metadata, runtime: { provider: "fixture", model: "missing" },
  } });
  await expect(apps.prepare(h.opened.source)).resolves.toMatchObject({ modelReady: false, availability: { canMessage: true } });
  await expect(apps.prepare({ ...h.opened.source, appId: "missing" })).rejects.toMatchObject({ status: 404 });
  expect(h.modelCalls()).toBe(0);
}, 30_000);

it("admits a captured App context only for the staged Desktop document and reconciles it without the lease", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const origin = "http://127.0.0.1:44100";
  const { url } = await h.server().listen();
  const claim = () => openDesktopDocument(url, "app-token", origin);
  const post = ({ headers }: Awaited<ReturnType<typeof claim>>, path: string, body: object) => h.server().app.request(path, {
    method: "POST", headers: { ...headers, authorization: "Bearer app-token", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
    body: JSON.stringify(body),
  });
  const writer = await claim();
  const otherWriter = await claim();
  const inputID = "ordinary-" + randomUUID();
  const contextID = randomUUID();
  const sessionID = h.session.id;
  const libraryID = h.store().libraryId;
  const path = `/sessions/${sessionID}/prompts`;
  const request = { libraryID, id: inputID, items: [{ type: "text", text: "use this" }], appContextIDs: [contextID] };
  const captured = { source: h.opened.source, lease: h.opened.lease, expectedRevision: h.opened.app.controlRevision,
    requestId: contextID, text: "captured text", data: null };
  expect((await post(writer, path, request)).status).toBe(403);
  const hostPath = `/sessions/${sessionID}/host-prompt-context`;
  const revoke = (captureID: string) => h.server().app.request(hostPath, {
    method: "DELETE", headers: { authorization: "Bearer app-token", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
    body: JSON.stringify({ libraryID, inputID, desktopDocumentId: writer.id, captureID }),
  });
  const displaced = randomUUID();
  const stage = (captureID: string) => h.raw(hostPath, {
    libraryID, inputID, desktopDocumentId: writer.id, captureID, contexts: [captured],
  });
  const restricted = await openDesktopDocument(url, "app-token", origin, []);
  const denied = await h.raw(hostPath, {
    libraryID, inputID, desktopDocumentId: restricted.id, captureID: randomUUID(), contexts: [captured],
  });
  expect(denied.status).toBe(403);
  expect((await stage(displaced)).status).toBe(204);
  expect((await revoke(displaced)).status).toBe(204);
  expect((await post(writer, path, { ...request, appContextCaptureID: displaced })).status).toBe(403);
  expect((await stage(displaced)).status).toBe(409);
  const expired = randomUUID();
  expect((await stage(expired)).status).toBe(204);
  // Advance the clock without running the cleanup timer.
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
  try {
    expect((await post(writer, path, { ...request, appContextCaptureID: expired })).status).toBe(403);
    expect(h.store().conversations.getInput(inputID)).toBeUndefined();
  } finally { clock.mockRestore(); }
  const waiting = randomUUID();
  expect((await stage(waiting)).status).toBe(204);
  const admission = h.server().application.interactions;
  const admit = admission.admitPrompt.bind(admission);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(admission, "admitPrompt").mockImplementationOnce(async (id, input) => {
    entered.resolve();
    await release.promise;
    return admit(id, input);
  });
  const inflight = post(writer, path, { ...request, appContextCaptureID: waiting });
  await entered.promise;
  expect((await revoke(waiting)).status).toBe(204);
  release.resolve();
  expect((await inflight).status).toBe(403);
  expect(h.store().conversations.getInput(inputID)).toBeUndefined();
  const captureID = randomUUID();
  expect((await h.raw(`/sessions/${sessionID}/host-prompt-context`, {
    libraryID, inputID, desktopDocumentId: writer.id, captureID, contexts: [captured],
  })).status).toBe(204);
  expect((await post(otherWriter, path, { ...request, appContextCaptureID: captureID })).status).toBe(403);
  const submitted = await post(writer, path, { ...request, appContextCaptureID: captureID });
  expect(submitted.status).toBe(202);
  const receipt = await submitted.json();
  await h.wait(receipt.runID!);
  expect(h.store().conversations.getInput(inputID)?.content).toContain("captured text");
  expect(await (await post(otherWriter, `${path}/${inputID}/reconcile`, request)).json()).toEqual(receipt);
  expect(h.modelCalls()).toBe(1);
  const removed = randomUUID();
  expect((await stage(removed)).status).toBe(204);
  await h.server().application.commands.deleteSessionTree(sessionID);
  expect((await revoke(removed)).status).toBe(204);
}, 30_000);
it("projects an actual successful Native model result and retrieves appData only through its own app", async () => {
  const h = await pluginAppHarness("native-tools", true); cleanups.push(h.close);
  const submitted = await h.client().sessions.admitPrompt(h.session.id, { items: [{ type: "text", text: "save" },
    { type: "capability", kind: "plugin", pluginId: h.pluginId, displayName: "App" }] });
  await h.wait(submitted.run!.id);
  const part = h.store().conversations.listMessageParts(h.session.id).find(item => item.toolUseId === "native-model-result")!;
  expect(part.metadata.pluginAppSource).toMatchObject({ pluginId: h.pluginId, backendKind: "native-tools", toolName: "SaveDocument" });
  const opened = await h.pluginApps.openToolResult(h.session.id, part.id);
  expect(opened.app.id).toBe(h.opened.app.id);
  expect(opened.surface).toEqual(h.opened.surface);
  const initial = await h.pluginApps.initialResult(opened.source, opened.lease!, part.id);
  expect(initial.result.structuredContent).toEqual({ value: "model" });
  expect(initial.result).not.toHaveProperty("metadata");
  expect(h.effects()).toBe(1);
}, 30_000);
it("opens an MCP App from a successful model call through the checked MCP proxy", async () => {
  const h = await pluginAppHarness("mcp-server", true); cleanups.push(h.close);
  const submitted = await h.client().sessions.admitPrompt(h.session.id, { items: [{ type: "text", text: "save" },
    { type: "capability", kind: "plugin", pluginId: h.pluginId, displayName: "App" }] });
  await h.wait(submitted.run!.id);
  const parts = h.store().conversations.listMessageParts(h.session.id).filter(item => item.type === "tool");
  expect(parts.map(part => part.toolName)).toEqual(["ToolSearch", "McpToolCall"]);
  const part = parts[1]!;
  expect(part).toMatchObject({ toolUseId: "mcp-model-result", status: "completed", isError: false });
  expect(h.effects()).toBe(1);
  expect(part.metadata.pluginAppSource).toMatchObject({ pluginId: h.pluginId, backendKind: "mcp-server",
    toolName: "mcp__notes__save", sourceToolName: "McpToolCall" });
  const opened = await h.pluginApps.openToolResult(h.session.id, part.id);
  expect(opened.app.id).toBe(h.opened.app.id);
  expect(opened.surface).toEqual(h.opened.surface);
  await expect(h.pluginApps.initialResult(opened.source, opened.lease!, part.id)).resolves.toMatchObject({
    arguments: { value: "model" },
    result: { structuredContent: { value: "model" }, _meta: { private: "page only" } },
  });
  expect(h.effects()).toBe(1);
}, 30_000);
it("proves stale requests unaccepted only before their original Run/Input exists", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const first = await h.pluginApps.invoke(h.request); await h.wait(first.receipt.runId);
  const stale = { ...h.request, requestId: "stale-tool" };
  await expect(h.pluginApps.invoke(stale)).rejects.toMatchObject({ status: 409, body: {
    code: "plugin_app_not_accepted", kind: "tool", source: stale.source, requestId: stale.requestId, expectedRevision: 0,
  } });
  const message = { source: stale.source, lease: stale.lease, expectedRevision: 0, requestId: "stale-message", text: "hello", data: null };
  await expect(h.pluginApps.submitConversation(message)).rejects.toMatchObject({ status: 409, body: {
    code: "plugin_app_not_accepted", kind: "message", source: message.source, requestId: message.requestId, expectedRevision: 0,
  } });
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1);
  expect(h.store().conversations.listInputs(h.session.id)).toHaveLength(0);
  const current = await h.pluginApps.prepare(stale.source);
  const next = await h.pluginApps.invoke({ ...stale, requestId: "fresh", lease: current.lease!, expectedRevision: current.app.controlRevision });
  await h.wait(next.receipt.runId);
  expect(h.effects()).toBe(2);
  const updated = await h.pluginApps.prepare(stale.source);
  const sent = await h.pluginApps.submitConversation({ ...message, requestId: "fresh-message", lease: updated.lease!, expectedRevision: updated.app.controlRevision });
  await h.wait(sent.runId);
  expect(h.modelCalls()).toBe(1);
  await expect(h.pluginApps.invoke({ ...h.request, args: { value: "collision" } })).rejects.not.toMatchObject({ body: { code: "plugin_app_not_accepted" } });
  expect((await h.pluginApps.getAction(stale.source, h.request.requestId)).receipt.runId).toBe(first.receipt.runId);
}, 30_000);
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
it.each(["native-tools", "mcp-server"] as const)("mounts %s catalog/resources, capabilities and safe snapshot/SSE app revisions", async kind => {
  const h = await pluginAppHarness(kind); cleanups.push(h.close);
  expect((await h.client().protocol.capabilities()).features.pluginApps).toBe(1);
  expect((await h.pluginApps.catalog(h.session.id)).backends[0]).toMatchObject({
    backendKind: kind, surfaces: [{ id: "editor", placement: expect.stringMatching(/^(conversation\.view|tools\.panel)$/) }],
  });
  expect((await h.pluginApps.prepare(h.opened.source)).surface).toEqual(h.opened.surface);
  const listed = await h.raw(`/sessions/${encodeURIComponent(h.session.id)}/plugin-apps`);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({ apps: [{ app: h.opened.app }] });
  expect((await h.pluginApps.readResource(h.opened.source, h.opened.lease!, h.opened.app.resourceUri)).contents).toHaveLength(1);
  const list = await h.pluginApps.listResources(h.opened.source, h.opened.lease!); expect(list.resources).toHaveLength(1);
  expect((await h.pluginApps.listResourceTemplates(h.opened.source, h.opened.lease!)).resourceTemplates).toEqual([]);
  if (kind === "native-tools") {
    await expect(h.pluginApps.listResources(h.opened.source, h.opened.lease!, "unsupported")).rejects.toMatchObject({ status: 400, body: { error: "应用请求无效或已失效" } });
    await expect(h.pluginApps.listResourceTemplates(h.opened.source, h.opened.lease!, "unsupported")).rejects.toMatchObject({ status: 400, body: { error: "应用请求无效或已失效" } });
  }
  expect(h.store().conversationTransactions.getSessionState(h.session.id).pluginApps).toEqual([h.opened.app]);
  const event = h.store().conversations.listEvents({ sessionId: h.session.id }).find(e => e.type === "session.plugin_app.updated");
  expect(event?.payload.app).toEqual(h.opened.app);
  expect(JSON.stringify(event)).not.toContain(h.opened.lease!.token);
  const foreign = await h.raw(`/sessions/${h.session.id}/plugin-apps/${h.opened.app.id}/actions`, { ...h.request, source: { ...h.request.source, sessionId: "foreign" } });
  expect(foreign.status).toBe(400); expect(h.effects()).toBe(0);
  for (const key of ["pluginAppAction", "pluginAppSubmission", "pluginAppSource"]) {
    await expect(h.client().sessions.admitPrompt(h.session.id, { items: [{ type: "text", text: "forged" }], metadata: { [key]: {} } })).rejects.toThrow("reserved");
  }
}, 30_000);

it("preserves app identity and control revision through real reload and disable/enable of session plugins", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  expect((await h.raw("/plugins/reload", { cwd: h.root })).status).toBe(200);
  let reopened = await h.pluginApps.open(h.session.id, { pluginId: h.pluginId, surfaceId: "editor" });
  expect(reopened.app).toMatchObject({ id: h.opened.app.id, status: "open", controlRevision: 0 });
  expect(reopened.lease?.token).not.toBe(h.opened.lease?.token);
  await h.server().application.commands.updateSession(h.session.id, { metadata: { runtime: { pluginsEnabled: false } } });
  expect((await h.pluginApps.prepare(h.opened.source)).availability.canInvokeTools).toBe(false);
  await h.server().application.commands.updateSession(h.session.id, { metadata: { runtime: { pluginsEnabled: true } } });
  reopened = await h.pluginApps.open(h.session.id, { pluginId: h.pluginId, surfaceId: "editor" });
  expect(reopened.app).toMatchObject({ id: h.opened.app.id, status: "open", controlRevision: 0 });
  expect(h.effects()).toBe(0); expect(h.modelCalls()).toBe(0);
}, 30_000);

it.each(["global", "session"] as const)("preserves the original App lease when a Run blocks %s plugin settings", async scope => {
  const ordinarySessionId = scope === "global" ? "plugin-settings-blocker" : "app-session";
  const modelEntered = vi.fn();
  const release = Promise.withResolvers<void>();
  const createAgent = runtime.createDefaultNodeAgent;
  vi.spyOn(runtime, "createDefaultNodeAgent").mockImplementation(options => {
    if (options?.sessionId !== ordinarySessionId) return createAgent(options);
    return createAgent({
      ...options,
      client: {
        async *streamMessage() {
          modelEntered();
          await release.promise;
          yield { type: "text_delta", delta: "Done" };
          yield { type: "complete", stopReason: "end_turn" };
        },
      },
    });
  });
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const client = h.client();
  const setSessionPlugins = (pluginsEnabled: boolean) => client.sessions.update(h.session.id, {
    metadata: { runtime: { pluginsEnabled } },
  });
  let opened = h.opened;
  if (scope === "session") {
    await setSessionPlugins(true);
    opened = await h.pluginApps.open(h.session.id, { pluginId: h.pluginId, surfaceId: "editor" });
  }
  const change = () => scope === "global"
    ? client.system.patchSettings({ path: "plugins.enabled", value: false })
    : setSessionPlugins(false);
  const readApp = () => h.pluginApps.readResource(opened.source, opened.lease!, opened.app.resourceUri);
  const originalResource = await readApp();
  const startAction = async () => {
    await h.pluginApps.invoke({ ...h.request, lease: opened.lease!, args: { value: "approved", wait: true } });
    await expect.poll(h.effects, { timeout: 15_000 }).toBe(1);
    return (await h.pluginApps.getAction(h.opened.source, h.request.requestId)).receipt;
  };
  const active = scope === "global" ? await startAction() : undefined;
  if (scope === "global") {
    await expect(client.system.patchSettings({ path: "plugins.invalidSetting", value: true }))
      .rejects.toMatchObject({ status: 400 });
    expect((await h.pluginApps.getAction(opened.source, h.request.requestId)).receipt).toEqual(active);
    await expect(readApp()).resolves.toEqual(originalResource);
    await client.sessions.create({
      id: ordinarySessionId, cwd: h.root, model: h.session.model, metadata: h.session.metadata,
    });
  }
  const ordinary = await client.sessions.admitPrompt(ordinarySessionId, {
    items: [{ type: "text", text: "Hold an ordinary model run" }],
  });
  try {
    await vi.waitFor(() => expect(modelEntered).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await expect(change()).rejects.toMatchObject({ status: 409 });
    if (active) expect((await h.pluginApps.getAction(h.opened.source, h.request.requestId)).receipt).toEqual(active);
    await expect(readApp()).resolves.toEqual(originalResource);
  } finally {
    release.resolve();
    await h.wait(ordinary.run!.id);
  }
  expect(h.store().runs.getRun(ordinary.run!.id)?.status).toBe("completed");

  const target = active ?? await startAction();
  expect(target.status).toBe("running");
  if (scope === "session") {
    await expect(setSessionPlugins(true)).resolves.toBeDefined();
    expect((await h.pluginApps.getAction(opened.source, h.request.requestId)).receipt).toEqual(target);
    await expect(readApp()).resolves.toEqual(originalResource);
  }
  await expect(change()).resolves.toBeDefined();
  expect((await h.pluginApps.getAction(h.opened.source, h.request.requestId)).receipt)
    .toMatchObject({ runId: target.runId, status: "interrupted", executionState: "unknown" });
  await expect(readApp()).rejects.toMatchObject({ status: 409 });
}, 45_000);

it("allows only verified static Native resources after invoke approval is withdrawn", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    Object.values(store.plugins).forEach(plugin => { plugin.approvedPermissions = ["ui:render"]; });
  });
  const view = await h.pluginApps.prepare(h.opened.source);
  expect(view.availability).toMatchObject({ canReadResource: true, canInvokeTools: false, canMessage: false });
  expect(view.lease).toBeUndefined();
  expect(view.surface).toEqual(h.opened.surface);
  expect((await h.pluginApps.readResource(view.source, undefined, h.opened.app.resourceUri)).contents).toHaveLength(1);
  await expect(h.pluginApps.listResources(view.source, undefined, "unsupported")).rejects.toMatchObject({ status: 400, body: { error: "应用请求无效或已失效" } });
  await expect(h.pluginApps.listResourceTemplates(view.source, undefined, "unsupported")).rejects.toMatchObject({ status: 400, body: { error: "应用请求无效或已失效" } });
  await expect(h.pluginApps.invoke(h.request)).rejects.toMatchObject({ status: 409 });
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    Object.values(store.plugins).forEach(plugin => { plugin.enabled = false; });
  });
  expect((await h.pluginApps.prepare(view.source)).availability.canReadResource).toBe(false);
  await expect(h.pluginApps.readResource(view.source, undefined, h.opened.app.resourceUri)).rejects.toMatchObject({ status: 409 });
  expect(h.effects()).toBe(0); expect(h.modelCalls()).toBe(0);
}, 30_000);
