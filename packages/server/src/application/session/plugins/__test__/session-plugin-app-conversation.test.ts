import { afterEach, expect, it, vi } from "vitest";
import { pluginAppHarness } from "../../../../../test-helpers/plugin-app-harness.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
it("proves non-admission during maintenance and accepts the same App request after the gate opens", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const tool = h.request;
  const rejectDuringMaintenance = async (kind: "tool" | "message", request: { requestId: string; expectedRevision: number }, send: () => Promise<unknown>) => {
    const maintenance = h.server().application.control.acquireGlobalMutation();
    expect(maintenance).toBeDefined();
    try {
      await expect(send()).rejects.toMatchObject({ status: 409, body: {
        code: "plugin_app_not_accepted", kind, reason: "busy", source: tool.source,
        requestId: request.requestId, expectedRevision: request.expectedRevision,
      } });
    } finally { maintenance?.release(); }
  };

  await rejectDuringMaintenance("tool", tool, () => h.pluginApps.invoke(tool));
  expect(h.store().runs.listRuns(h.session.id)).toHaveLength(0);
  expect(h.effects()).toBe(0);
  const action = await h.pluginApps.invoke(tool);
  await h.wait(action.receipt.runId);
  expect(h.effects()).toBe(1);

  const current = await h.pluginApps.prepare(tool.source);
  const message = { source: tool.source, lease: current.lease!, requestId: "maintenance-message",
    expectedRevision: current.app.controlRevision, text: "Explain the selection", data: { selected: 1 } };
  await rejectDuringMaintenance("message", message, () => h.pluginApps.submitConversation(message));
  expect(h.store().conversations.listInputs(h.session.id)).toHaveLength(0);
  expect(h.modelCalls()).toBe(0);
  const submission = await h.pluginApps.submitConversation(message);
  await h.wait(submission.runId);
  expect(h.modelCalls()).toBe(1);

  const maintenance = h.server().application.control.acquireGlobalMutation();
  expect(maintenance).toBeDefined();
  try {
    expect((await h.pluginApps.invoke(tool)).receipt.runId).toBe(action.receipt.runId);
    expect((await h.pluginApps.submitConversation(message)).runId).toBe(submission.runId);
  } finally { maintenance?.release(); }
}, 30_000);

it("admits separate ordinary messages, atomically records provenance and never duplicates a model run", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const input = { source: h.opened.source, lease: h.opened.lease!, requestId: "msg-1", expectedRevision: 0, text: "Explain the selection", data: { selected: 1 } };
  const [a, b] = await Promise.all([h.pluginApps.submitConversation(input), h.pluginApps.submitConversation(input)]);
  expect(a.runId).toBe(b.runId); await h.wait(a.runId);
  const retry = await h.pluginApps.submitConversation({ ...input, lease: { token: "expired", backendGeneration: "old" } });
  expect(retry.runId).toBe(a.runId);
  await expect(h.pluginApps.submitConversation({ ...input, text: "Different" })).rejects.toMatchObject({ status: 409 });
  const second = await h.pluginApps.submitConversation({ ...input, requestId: "msg-2", text: "Next selection" }); await h.wait(second.runId);
  expect(second.runId).not.toBe(a.runId);
  expect(h.store().conversations.listInputs(h.session.id)).toHaveLength(2);
  expect(h.store().pluginApps.get(h.opened.app.id)).toMatchObject({ status: "open", controlRevision: 0 });
  expect(h.modelCalls()).toBe(2); expect(h.effects()).toBe(0);
  const stored = h.store().conversations.getInput(a.inputId)!;
  expect(stored.metadata.pluginAppSubmission).toEqual(h.store().runs.getRun(a.runId)?.metadata.pluginAppSubmission);
  const fork = h.store().conversationTransactions.forkSessionWithHistory({ sourceSessionId: h.session.id,
    session: { cwd: h.root, model: "never" } });
  expect(h.store().conversations.listInputs(fork.id)).toHaveLength(2);
  expect(h.store().conversations.listInputs(fork.id).every(item => !Object.hasOwn(item.metadata, "pluginAppSubmission"))).toBe(true);
  expect(h.store().pluginApps.list(fork.id)).toEqual([]);
}, 30_000);
it("validates explicit composer references in ordinary admission, preserves deduplication and never persists credentials", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const context = { source: h.opened.source, lease: h.opened.lease!, requestId: "selection-1", expectedRevision: 0,
    text: "Selected paragraph", data: { selection: [1, 2] } };
  const request = {
    id: "composer-1", items: [{ type: "text" as const, text: "Explain this" }], pluginAppContexts: [context],
  };
  const first = await h.client().sessions.admitPrompt(h.session.id, request); await h.wait(first.run!.id);
  const retry = await h.client().sessions.admitPrompt(h.session.id, request);
  expect(retry.input.id).toBe(first.input.id); expect(retry.run?.id).toBe(first.run?.id);
  expect(h.modelCalls()).toBe(1);
  const input = h.store().conversations.getInput(first.input.id)!;
  expect(input.content).toContain("Selected paragraph"); expect(input.content).toContain('"selection":[1,2]');
  const persisted = JSON.stringify({ input, runs: h.store().runs.listRuns(h.session.id) });
  expect(persisted).not.toContain(context.lease.token);
  expect(persisted).not.toContain("backendGeneration"); expect(persisted).not.toContain("pluginAppContexts");
  const snapshot = await h.raw(`/sessions/${h.session.id}/state`);
  expect(snapshot.status).toBe(200);
  expect(await snapshot.text()).not.toContain(context.lease.token);
}, 30_000);
it("rejects wrong-session, stale and closed composer sources before Input/Run admission", async () => {
  const h = await pluginAppHarness("native-tools"); cleanups.push(h.close);
  const context = { source: h.opened.source, lease: h.opened.lease!, requestId: "selection", expectedRevision: 0,
    text: "Selected paragraph", data: null };
  const request = {
    items: [{ type: "text" as const, text: "draft" }], pluginAppContexts: [context],
  };
  const other = h.store().sessions.create({ cwd: h.root, model: "never" });
  await expect(h.client().sessions.admitPrompt(other.id, { ...request, id: "wrong" })).rejects.toMatchObject({ status: 409 });
  const stale = { ...request, id: "stale", pluginAppContexts: [{ ...context, expectedRevision: 99 }] };
  await expect(h.client().sessions.admitPrompt(h.session.id, stale)).rejects.toMatchObject({ status: 409 });
  await h.pluginApps.close(context.source, { expectedRevision: 0 });
  await expect(h.client().sessions.admitPrompt(h.session.id, { ...request, id: "closed" })).rejects.toMatchObject({ status: 409 });
  expect(h.store().conversations.listInputs(h.session.id)).toEqual([]); expect(h.modelCalls()).toBe(0);
  // Removing the reference leaves the existing ordinary input path available.
  const ordinary = await h.client().sessions.admitPrompt(h.session.id, { id: "ordinary", items: request.items }); await h.wait(ordinary.run!.id);
  expect(h.modelCalls()).toBe(1);
}, 30_000);
