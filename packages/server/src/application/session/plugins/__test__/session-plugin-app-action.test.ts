import { afterEach, expect, it, vi } from "vitest";
import * as runtime from "@vykor/agent-runtime";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { updateInstalledPluginStore } from "@vykor/plugins";
import { pluginAppHarness } from "../../../../../test-helpers/plugin-app-harness.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function fixture(kind: "native-tools" | "mcp-server") { const h = await pluginAppHarness(kind); cleanups.push(h.close); return h; }

it("reports busy only before admission and permits a fresh retry without duplicate effects", async () => {
  const h = await fixture("native-tools");
  h.store().runs.createRun({ id: "other-work", sessionId: h.session.id });
  await expect(h.pluginApps.invoke(h.request)).rejects.toMatchObject({ status: 409, body: {
    code: "plugin_app_not_accepted", kind: "tool", reason: "busy", source: h.request.source,
    requestId: h.request.requestId, expectedRevision: h.request.expectedRevision,
  } });
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1);
  expect(h.effects()).toBe(0);
  h.store().runs.updateRun("other-work", { status: "completed" });
  const accepted = await h.pluginApps.invoke(h.request);
  await h.wait(accepted.receipt.runId);
  expect(h.effects()).toBe(1);
  const stale = await h.pluginApps.invoke({ ...h.request, requestId: "stale" }).catch(error => error);
  // A stale revision must not be advertised as safely retryable busy work.
  expect(stale).toMatchObject({ status: 409, body: { code: "plugin_app_not_accepted" } });
  expect(stale.body).not.toHaveProperty("reason", "busy");
}, 30_000);

it("proves an MCP lease lost before admission was rejected and permits a fresh request", async () => {
  const h = await fixture("mcp-server");
  const apps = h.server().application.pluginApps!.apps;
  const assertCanInvoke = apps.assertCanInvoke.bind(apps);
  vi.spyOn(apps, "assertCanInvoke").mockImplementationOnce(async (source, lease) => {
    const current = await assertCanInvoke(source, lease);
    apps.invalidateLease(source);
    return current;
  });
  const { source, requestId, expectedRevision } = h.request;
  await expect(h.pluginApps.invoke(h.request)).rejects.toMatchObject({ status: 409, body: {
    code: "plugin_app_not_accepted", kind: "tool", source, requestId, expectedRevision,
  } });
  await expect(h.pluginApps.getAction(source, requestId)).rejects.toMatchObject({ status: 404 });
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(0);
  expect(h.effects()).toBe(0);

  const current = await h.pluginApps.prepare(source);
  expect(current.lease).not.toEqual(h.request.lease);
  const fresh = { ...h.request, lease: current.lease!, expectedRevision: current.app.controlRevision, requestId: "fresh" };
  vi.spyOn(h.store().runs, "createRun").mockImplementationOnce(() => { throw new Error("unexpected store failure"); });
  await expect(h.pluginApps.invoke({ ...fresh, requestId: "storage-failure" })).rejects.toMatchObject({
    status: 409, body: { error: "应用请求无效或已失效" },
  });
  const accepted = await h.pluginApps.invoke(fresh);
  await h.wait(accepted.receipt.runId);
  expect(h.effects()).toBe(1);
}, 30_000);

it("admits a declared payload over 1 MiB with one original receipt and no repeated permission review", async () => {
  const h = await pluginAppHarness("native-tools", false, true); cleanups.push(h.close);
  // The saved result exceeds the page-result budget, while the original Run must remain completed.
  const request = { ...h.request, args: { value: "x".repeat(1100 * 1024) } };
  const accepted = await h.pluginApps.invoke(request);
  await h.wait(accepted.receipt.runId);
  const settled = await h.pluginApps.getAction(request.source, request.requestId);
  expect(settled.receipt).toMatchObject({ status: "completed", executionState: "completed" });
  expect(settled.dataError).toBeDefined();
  expect((await h.pluginApps.invoke(request)).receipt).toEqual(settled.receipt);
  const part = h.store().conversations.listMessageParts(h.session.id).find(p => p.type === "tool");
  expect(part?.input).toEqual(request.args);
  expect(h.effects()).toBe(1);
  expect(h.reviews).toHaveLength(0);
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1);
}, 30_000);

it.each(["native-tools", "mcp-server"] as const)("deduplicates %s by stable identity, retains exact result, rejects revision drift", async kind => {
  const h = await fixture(kind);
  const [a, b] = await Promise.all([h.pluginApps.invoke(h.request), h.pluginApps.invoke(h.request)]);
  expect(a.receipt.runId).toBe(b.receipt.runId);
  await h.wait(a.receipt.runId);
  const result = await h.pluginApps.getAction(h.opened.source, h.request.requestId);
  expect(result.receipt.executionState).toBe("completed");
  expect(result.result?.structuredContent).toEqual({ value: "approved" });
  expect(h.effects()).toBe(1); expect(h.modelCalls()).toBe(0);
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1);
  expect(h.store().conversations.listInputs(h.session.id)).toHaveLength(0);
  const changedLease = { ...h.request, lease: { ...h.request.lease, token: "expired" } };
  expect((await h.pluginApps.invoke(changedLease)).receipt).toEqual(result.receipt);
  for (const patch of [{ args: { value: "different" } }, { expectedRevision: 2 }])
    await expect(h.pluginApps.invoke({ ...h.request, ...patch })).rejects.toMatchObject({ status: 409 });
  await h.pluginApps.close(h.opened.source, { expectedRevision: 2 });
  expect((await h.pluginApps.getAction(h.opened.source, h.request.requestId)).receipt).toEqual(result.receipt);
  expect(h.reviews[0]?.evidence.userInstruction).toContain("approved");
}, 30_000);

it("retains a Native returned error as completed and deduplicates its request", async () => {
  const h = await fixture("native-tools");
  const request = { ...h.request, args: { value: "forge" } };
  const accepted = await h.pluginApps.invoke(request); await h.wait(accepted.receipt.runId);
  const response = await h.pluginApps.getAction(h.opened.source, "request");
  expect(response.receipt).toMatchObject({ status: "failed", executionState: "completed" });
  const parts = h.store().conversations.listMessageParts(h.session.id).filter(p => p.type === "tool");
  expect(parts).toHaveLength(1);
  expect(parts[0]?.output).toMatchObject({ content: [{ type: "text", text: "Saved" }], isError: true, executionState: "completed", metadata: { appData: { value: "forge" } } });
  expect((await h.pluginApps.invoke(request)).receipt).toEqual(response.receipt);
  const prepared = await h.pluginApps.prepare(h.opened.source);
  expect(prepared.availability.canInvokeTools).toBe(true);
  expect(h.effects()).toBe(1); expect(h.modelCalls()).toBe(0);
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1);
}, 30_000);

it.each(["native-tools", "mcp-server"] as const)("preserves closed state and unknown execution when a running %s call is cancelled", async kind => {
  const h = await fixture(kind);
  const first = await h.pluginApps.invoke({ ...h.request, args: { value: "approved", wait: true } });
  await expect.poll(h.effects, { timeout: 15_000 }).toBe(1);
  await h.pluginApps.close(h.opened.source, { expectedRevision: 1 });
  await h.pluginApps.cancelAction(h.opened.source, "request"); await h.wait(first.receipt.runId);
  expect(h.store().pluginApps.get(h.opened.app.id)).toMatchObject({ status: "closed", controlRevision: 3, lastActionRunId: first.receipt.runId });
  expect((await h.pluginApps.getAction(h.opened.source, "request")).receipt.executionState).toBe("unknown");
  expect(h.effects()).toBe(1); expect(h.modelCalls()).toBe(0);
}, 30_000);

it("preserves an active App action when another Run blocks HTTP plugin reload, then interrupts it on retry", async () => {
  const h = await fixture("native-tools");
  const ordinarySessionId = "ordinary-reload-blocker";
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
  const ordinarySession = await h.client().sessions.create({
    id: ordinarySessionId, cwd: h.root, model: h.session.model, metadata: h.session.metadata,
  });
  const runControl = h.server().application.runControl;
  const interrupt = vi.spyOn(runControl, "interruptRun");
  const readApp = () => h.pluginApps.readResource(
    h.opened.source, h.opened.lease!, h.opened.app.resourceUri,
  );
  const action = () => h.pluginApps.getAction(h.opened.source, h.request.requestId);
  const originalResource = await readApp();
  const accepted = await h.pluginApps.invoke({
    ...h.request,
    args: { value: "approved", wait: true },
  });
  await expect.poll(h.effects, { timeout: 15_000 }).toBe(1);
  const active = await action();
  expect(active.receipt.status).toBe("running");

  const ordinary = await h.client().sessions.admitPrompt(ordinarySession.id, {
    items: [{ type: "text", text: "Hold an ordinary model run" }],
  });
  try {
    await vi.waitFor(() => expect(modelEntered).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect((await h.raw("/plugins/reload", { cwd: h.root })).status).toBe(409);
    expect((await action()).receipt).toEqual(active.receipt);
    expect(interrupt).not.toHaveBeenCalled();
    await expect(readApp()).resolves.toEqual(originalResource);
  } finally {
    release.resolve();
    await h.wait(ordinary.run!.id);
  }

  expect(h.store().runs.getRun(ordinary.run!.id)?.status).toBe("completed");
  const draining = vi.fn();
  const finishDrain = Promise.withResolvers<void>();
  const waitForRuns = runControl.waitForRuns.bind(runControl);
  vi.spyOn(runControl, "waitForRuns").mockImplementation(async runIds => {
    if (runIds.includes(accepted.receipt.runId)) {
      draining();
      await finishDrain.promise;
    }
    await waitForRuns(runIds);
  });
  const reloading = h.raw("/plugins/reload", { cwd: h.root });
  try {
    await vi.waitFor(() => expect(draining).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(interrupt).toHaveBeenCalledWith(h.session.id, accepted.receipt.runId, "plugin_app_cancelled");
    await expect(h.client().sessions.admitPrompt(ordinarySession.id, {
      id: "prompt-during-reload", items: [{ type: "text", text: "Run during plugin reload" }],
    })).rejects.toMatchObject({ status: 409 });
    expect(h.store().conversations.getInput("prompt-during-reload")).toBeUndefined();
  } finally {
    finishDrain.resolve();
    await reloading;
  }
  expect((await reloading).status).toBe(200);
  expect((await action()).receipt).toMatchObject({
    runId: accepted.receipt.runId, status: "interrupted", executionState: "unknown",
  });
  await expect(readApp()).rejects.toMatchObject({ status: 409 });
}, 45_000);

it.each(["native-tools", "mcp-server"] as const)("keeps %s unknown after failed result save, reopen and daemon restart, and rejects generic resume", async kind => {
  const h = await fixture(kind);
  const original = h.store().conversations.upsertMessagePart.bind(h.store().conversations);
  let fault = true;
  vi.spyOn(h.store().conversations, "upsertMessagePart").mockImplementation(input => {
    if (fault && input.output !== undefined) { fault = false; throw new Error("disk failure after side effect"); }
    return original(input);
  });
  const first = await h.pluginApps.invoke(h.request); await h.wait(first.receipt.runId);
  expect((await h.pluginApps.getAction(h.opened.source, "request")).receipt.executionState).toBe("unknown");
  expect(h.effects()).toBe(1);
  await h.pluginApps.close(h.opened.source, { expectedRevision: 2 });
  await h.restart();
  const reopened = await h.pluginApps.open(h.session.id, { pluginId: h.pluginId, surfaceId: "editor" });
  expect(reopened.app.id).toBe(h.opened.app.id); expect(reopened.availability.reason).toBe("action-unconfirmed");
  expect((await h.raw("/plugins/reload", { cwd: h.root })).status).toBe(200);
  expect((await h.pluginApps.prepare(reopened.source)).availability.reason).toBe("action-unconfirmed");
  await expect(h.pluginApps.invoke({ ...h.request, requestId: "new", lease: reopened.lease!, expectedRevision: reopened.app.controlRevision })).rejects.toMatchObject({ status: 409 });
  await expect(h.pluginApps.submitConversation({ source: reopened.source, lease: reopened.lease!, requestId: "message", expectedRevision: reopened.app.controlRevision, text: "continue", data: {} })).rejects.toMatchObject({ status: 409 });
  expect((await h.raw(`/sessions/${h.session.id}/runs/${first.receipt.runId}/resume`, {})).status).toBe(409);
  expect((await h.pluginApps.invoke(h.request)).receipt.executionState).toBe("unknown");
  expect(h.effects()).toBe(1); expect(h.modelCalls()).toBe(0);
}, 40_000);

it.each(["native-tools", "mcp-server"] as const)("rechecks %s approval after reviewer waits and executes zero calls after revocation", async kind => {
  const h = await fixture(kind);
  h.beforeReview(async () => { await updateInstalledPluginStore(getInstalledPluginStorePath(), store => { Object.values(store.plugins).forEach(p => { p.enabled = false; }); }); });
  const first = await h.pluginApps.invoke(h.request); await h.wait(first.receipt.runId);
  expect((await h.pluginApps.getAction(h.opened.source, "request")).receipt.executionState).toBe("not_started");
  expect(h.effects()).toBe(0); expect(h.modelCalls()).toBe(0);
}, 30_000);

it.each(["approved", "forge"])("retains the Native write outcome and original SQLite Part after a post-hook failure (%s)", async value => {
  const postHook = vi.fn(() => { throw new Error("post-return hook failed"); });
  const h = await pluginAppHarness("native-tools", false, false, {
    setup({ hookExecutor }) {
      const execute = hookExecutor.execute.bind(hookExecutor);
      hookExecutor.execute = async (event, context) => {
        if (event === "post_tool_use") postHook();
        return execute(event, context);
      };
    },
  });
  cleanups.push(h.close);
  const request = { ...h.request, args: { value } };
  const accepted = await h.pluginApps.invoke(request); await h.wait(accepted.receipt.runId);
  const response = await h.pluginApps.getAction(h.opened.source, "request");
  const executionState = "completed";
  expect(response.receipt).toMatchObject({ status: value === "forge" ? "failed" : "completed", executionState });
  expect(response.result).toMatchObject({ content: [{ type: "text", text: "Saved" }], structuredContent: { value } });
  const parts = h.store().conversations.listMessageParts(h.session.id).filter(p => p.type === "tool");
  expect(parts).toHaveLength(1);
  expect(parts[0]?.output).toMatchObject({ content: [{ type: "text", text: "Saved" }], executionState, metadata: { appData: { value } } });
  expect(parts[0]?.isError).toBe(value === "forge");
  // Only complete returned text receives an archive handle.
  const { resultRef, ...storedOutput } = parts[0]!.output as Record<string, unknown>;
  expect(resultRef).toMatchObject({ toolName: "SaveDocument", totalChars: 5 });
  expect((await h.pluginApps.invoke(request)).receipt).toEqual(response.receipt);
  expect(postHook).toHaveBeenCalledOnce();
  expect(h.effects()).toBe(1); expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1); expect(h.modelCalls()).toBe(0);
}, 30_000);
it.each(["mcp-malformed", "mcp-oversized", "mcp-valid", "invalid-app-data"])("persists the completed Native %s result before page conversion", async value => {
  const h = await fixture("native-tools");
  const accepted = await h.pluginApps.invoke({ ...h.request, args: { value } }); await h.wait(accepted.receipt.runId);
  const response = await h.pluginApps.getAction(h.opened.source, "request");
  expect(response.receipt).toMatchObject({ status: "completed", executionState: "completed" });
  expect(response.result?.content).toEqual([{ type: "text", text: "Saved" }]);
  expect(response.result).not.toHaveProperty("_meta");
  if (value === "invalid-app-data") expect(response.dataError).toBe("plugin_app_invalid_data");
  else expect(response.result?.structuredContent).toEqual({ value });
  const part = h.store().conversations.listMessageParts(h.session.id).find(p => p.type === "tool");
  expect(part?.output).toMatchObject({ content: [{ type: "text", text: "Saved" }], executionState: "completed" });
  expect(part?.output).not.toHaveProperty("mcpResult");
  expect(h.effects()).toBe(1); expect(h.store().runs.listRuns(h.session.id)).toHaveLength(1);
}, 30_000);
