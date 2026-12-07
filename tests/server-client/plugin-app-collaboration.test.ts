import {hostedAgentFactory} from "../../packages/server/test-helpers/hosted-agent.js";
import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { MarketplaceRepository } from "@vykor/plugin-sources";
import { SessionStore } from "@vykor/services";
import { HttpTransport, VykorClient, type AdmitClientPromptInput } from "@rzx/client";
import { CURRENT_PROTOCOL_VERSION, decodeSessionStateSnapshot, type PluginAppConversationRequest } from "@vykor/protocol";
import { installNotesAppFixture } from "../../packages/agent-runtime/test-helpers/notes-app-fixture.js";
import { VykorHttpServer } from "../../packages/server/src/http/server.js";
import type { DaemonApplication } from "../../packages/server/src/application/daemon-application.js";
import { createDefaultPluginService } from "../../packages/server/src/application/default-services/extensions/plugin-service.js";
import { createDefaultSettingsService } from "../../packages/server/src/application/default-services/configuration/settings-service.js";
import { createDefaultModelService } from "../../packages/server/src/application/default-services/models/model-service.js";
import { createMarketplaceService } from "../../packages/server/src/application/default-services/extensions/marketplace-service.js";
import { zipPluginFixture } from "../../packages/server/test-helpers/plugin-archive-fixture.js";

it("shares one Notes revision and its MCP resource watch across an unrelated marketplace install", async () => {
  const root = mkdtempSync(join(tmpdir(), "notes-http-")); vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  const fixture = await installNotesAppFixture(root, true, undefined, "notes-session"), store = new SessionStore({ path: join(root, "sessions.db") });
  const settings = { apiFormat: "openai" as const, provider: "fixture", model: "never", maxTurns: 4,
    customProviders: [{ id: "fixture", displayName: "Fixture", apiFormat: "openai" as const, baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "never", displayName: "Fixture" }] }],
    permission: { mode: "full_access" as const }, sandbox: { enabled: false }, memory: { enabled: false } };
  const unrelated = { id: "example.extra-skill", name: "extra-skill", version: "1.0.0" };
  const feedUrl = "https://plugins.example/marketplace.json", zipUrl = "https://plugins.example/extra.zip";
  const zip = zipPluginFixture({
    ".vykor-plugin/plugin.json": JSON.stringify({ schemaVersion: 1, ...unrelated, components: { skills: ["./skills/extra"] } }),
    "skills/extra/SKILL.md": "---\nname: extra\ndescription: Additional fixture skill\n---\nA note.\n",
  });
  const feed = JSON.stringify({ schemaVersion: 1, id: "fixture", name: "Fixture", owner: { name: "Fixture" }, plugins: [{
    ...unrelated, category: "productivity", componentTypes: ["skills"], requires: { host: ">=1.2.20" },
    artifact: { url: zipUrl, sha256: createHash("sha256").update(zip).digest("hex"), size: zip.length },
    source: { repository: "https://github.com/example/plugins", commit: "a".repeat(40), path: "extra" },
  }] });
  const repository = new MarketplaceRepository({ directory: join(root, "market-sources"), async request(url) {
    const body = url.href === feedUrl ? Buffer.from(feed) : url.href === zipUrl ? zip : undefined;
    return { status: body ? 200 : 404, headers: {}, body: Readable.from(body ? [body] : []) };
  } });
  const modelEdit = { operationId: "fresh-write", expectedRevision: 0, start: 0, end: 0, text: "Model edit. " };
  let calls = 0, notesRuntimes = 0, writeWithModel = false;
  const server = new VykorHttpServer({ store, settings, token: "secret", logger: () => {},
    services: {
      plugin: { ...createDefaultPluginService({ current: settings }), marketplace: createMarketplaceService({ repository, hostVersion: "1.2.35" }) },
      settings: createDefaultSettingsService({ current: settings }), model: createDefaultModelService({ current: settings }),
    },
    createAgent: hostedAgentFactory(async ({ options, session }) => {
      if (session.id === "notes-session") notesRuntimes++;
      return createDefaultNodeAgent({ ...options, approvalMode: "full_access",
        capabilityOverrides: { ...options.capabilityOverrides, terminal: false, memory: false },
        client: { async *streamMessage() {
          if (calls++ === 0) { yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "model-read", name: "mcp__notes__read_note", input: {} } }; yield { type: "complete", stopReason: "tool_use" }; }
          else if (writeWithModel) {
            writeWithModel = false;
            yield { type: "tool_use_start", toolUse: { type: "tool_use", id: modelEdit.operationId, name: "mcp__notes__apply_note_operations", input: modelEdit } };
            yield { type: "complete", stopReason: "tool_use" };
          } else { yield { type: "text_delta", delta: "done" }; yield { type: "complete", stopReason: "end_turn" }; }
        } },
      });
    }),
  });
  const abort = new AbortController();
  try {
    await server.application.ready();
    const session = store.sessions.create({ id: "notes-session", cwd: root, model: "never", metadata: { runtime: { provider: "fixture", model: "never", approvalMode: "full_access" } } });
    const address = await server.listen({ port: 0 });
    const connection = { baseUrl: address.url, token: "secret" };
    const transport = new HttpTransport(connection);
    const agentClient = new VykorClient(connection);
    const { pluginApps } = agentClient;
    const opened = await pluginApps.open({ sessionId: session.id, pluginId: fixture.pluginId, surfaceId: "notes" });
    expect(opened.tools!.map(tool => tool.name)).toContain("save_note_draft");
    expect(opened.tools!.map(tool => tool.name)).not.toContain("read_note");
    const context: PluginAppConversationRequest = {
      source: opened.source, lease: opened.lease!, requestId: "note-selection",
      expectedRevision: opened.app.controlRevision, text: "Selected note text", data: { selected: 1 },
    };
    const prompt: AdmitClientPromptInput & { pluginAppContexts: PluginAppConversationRequest[] } = {
      id: "read-note",
      items: [{ type: "text", text: "read note" }, { type: "capability", kind: "plugin", pluginId: fixture.pluginId, displayName: "Notes" }],
      pluginAppContexts: [context],
    };
    const stalePrompt: typeof prompt = {
      ...prompt, id: "read-with-stale-selection",
      pluginAppContexts: [{ ...context, expectedRevision: context.expectedRevision + 1 }],
    };
    await expect(agentClient.sessions.admitPrompt(session.id, stalePrompt)).rejects.toMatchObject({ status: 409 });
    expect(store.conversations.listInputs(session.id)).toEqual([]);
    const submit = await agentClient.sessions.admitPrompt(session.id, prompt);
    expect(submit.input.content).toContain(context.text);
    expect(submit.input.content).toContain('"selected":1');
    await server.application.runControl.waitForRuns([submit.run!.id]);
    const part = store.conversations.listMessageParts(session.id).find(part => part.toolUseId === "model-read")!;
    expect(part?.metadata.pluginAppSource).toMatchObject({ pluginId: fixture.pluginId, toolName: "mcp__notes__read_note" });
    const viaResult = await pluginApps.openToolResult({ sessionId: session.id, sourcePartId: part.id });
    expect(viaResult.app.id).toBe(opened.app.id);
    const raw = await pluginApps.initialResult({ source: viaResult.source, lease: viaResult.lease!, sourcePartId: part.id });
    expect(raw.result._meta).toEqual({ editor: "notes-app" });
    const applicationSnapshot = decodeSessionStateSnapshot(
      await transport.request(`/sessions/${encodeURIComponent(session.id)}/state`),
    );
    expect(applicationSnapshot.pluginApps).toContainEqual(expect.objectContaining({ id: opened.app.id }));
    const transcript = await agentClient.sessions.getState(session.id);
    expect(transcript).not.toHaveProperty("pluginApps");
    expect(transcript.parts).toEqual(applicationSnapshot.parts);
    expect(transcript.parts.find(item => item.id === part.id)?.metadata.pluginAppSource)
      .toEqual(part.metadata.pluginAppSource);
    expect(JSON.stringify(transcript)).not.toContain('"editor":"notes-app"');
    const unauthorized = await fetch(address.url + "/sessions/plugin-app-notifications/stream", { method: "POST", headers: { "content-type": "application/json", "x-vykor-protocol-version": String(CURRENT_PROTOCOL_VERSION) }, body: JSON.stringify({ watches: [] }) });
    expect(unauthorized.status).toBe(401);
    const noteSource = { source: viaResult.source, lease: viaResult.lease!, uri: "notes://welcome" };
    const readNote = async (): Promise<{ revision: number; text: string }> => {
      const { contents } = await pluginApps.readResource(noteSource);
      const note = contents[0];
      if (!note || typeof note !== "object" || !("text" in note) || typeof note.text !== "string")
        throw new Error("Note resource is missing");
      return JSON.parse(note.text);
    };
    const initial = await readNote();
    expect(initial.revision).toBe(0);
    const staleSave = {
      source: viaResult.source, lease: viaResult.lease!, requestId: "stale-save", expectedRevision: viaResult.app.controlRevision,
      toolName: "save_note_draft", args: { operationId: "stale-save", expectedRevision: initial.revision, text: "App edit." },
    };
    const watches = [{ source: viaResult.source, lease: viaResult.lease!, leaseGeneration: 7, uris: ["ui://notes/editor", "notes://welcome"] }];
    const stream = pluginApps.notifications({ watches }, { signal: abort.signal })[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ kind: "resync" });
    const pending = stream.next();
    // Cleanup can abort this read before the assertions reach it.
    void pending.catch(() => {});
    const { sources } = await agentClient.plugins.marketplaceAddSource({ url: feedUrl });
    const candidate = await agentClient.plugins.marketplacePreview({
      cwd: root, sourceId: sources.find(source => source.url === feedUrl)!.id, pluginId: unrelated.id, version: unrelated.version,
    });
    await expect(agentClient.plugins.marketplaceInstall({
      cwd: root, candidateId: candidate.candidateId, operationId: "unrelated-market-install", approvedPermissions: candidate.requestedPermissions,
    })).resolves.toMatchObject({ status: "installed", pluginId: unrelated.id });
    await pluginApps.catalog({ sessionId: session.id });
    writeWithModel = true;
    const fresh = await agentClient.sessions.admitPrompt(session.id, {
      id: modelEdit.operationId,
      items: [{ type: "text", text: "change note" }, { type: "capability", kind: "plugin", pluginId: fixture.pluginId, displayName: "Notes" }],
    });
    await server.application.runControl.waitForRuns([fresh.run!.id]);
    expect(store.runs.getRun(fresh.run!.id)?.status).toBe("completed");
    const freshPart = store.conversations.listMessageParts(session.id).find(part => part.toolUseId === modelEdit.operationId);
    expect(freshPart).toMatchObject({ isError: false });
    const freshText = modelEdit.text + initial.text;
    const readPersistedNote = () => JSON.parse(readFileSync(fixture.effectFile, "utf8"));
    expect(readPersistedNote()).toMatchObject({ revision: 1, text: freshText });

    const stale = await pluginApps.invoke(staleSave);
    await server.application.runControl.waitForRuns([stale.receipt.runId]);
    const rejected = await pluginApps.getAction({ source: viaResult.source, requestId: staleSave.requestId });
    expect(rejected).toMatchObject({
      receipt: { status: "failed", executionState: "completed", expectedRevision: staleSave.expectedRevision },
      result: { isError: true, content: [{ text: expect.stringContaining("revision_conflict") }] },
    });
    expect(readPersistedNote()).toMatchObject({ revision: 1, text: freshText });
    const update = { kind: "resource-updated", appId: opened.app.id, uri: "notes://welcome", leaseGeneration: 7 };
    expect((await pending).value).toMatchObject(update);
    const refreshed = await pluginApps.prepare(viaResult.source);
    expect(refreshed.lease).toEqual(viaResult.lease);
    const latest = await readNote();
    expect(latest).toMatchObject({ revision: 1, text: freshText });
    const mergedText = latest.text + "\n" + staleSave.args.text;
    const retry = await pluginApps.invoke({
      ...staleSave, requestId: "save-after-refresh", expectedRevision: refreshed.app.controlRevision,
      args: { operationId: "save-after-refresh", expectedRevision: latest.revision, text: mergedText },
    });
    await server.application.runControl.waitForRuns([retry.receipt.runId]);
    expect((await stream.next()).value).toMatchObject(update);
    const saved = await pluginApps.getAction({ source: viaResult.source, requestId: "save-after-refresh" });
    expect(saved).toMatchObject({
      receipt: { status: "completed", executionState: "completed" },
      result: { structuredContent: { revision: 2, text: mergedText, operationId: "save-after-refresh" } },
    });
    const persisted = readPersistedNote();
    expect(persisted).toMatchObject({
      revision: 2, text: mergedText,
      operations: {
        "fresh-write": { result: { revision: 1, text: freshText, operationId: "fresh-write" } },
        "save-after-refresh": { result: { revision: 2, text: mergedText, operationId: "save-after-refresh" } },
      },
    });
    expect(Object.keys(persisted.operations)).toEqual(["fresh-write", "save-after-refresh"]);
    expect(notesRuntimes).toBe(1);
    const secondSession = store.sessions.create({ id: "notes-second-session", cwd: root, model: "never", metadata: { runtime: { provider: "fixture", model: "never", approvalMode: "full_access" } } });
    const second = await pluginApps.open({ sessionId: secondSession.id, pluginId: fixture.pluginId, surfaceId: "notes" });
    const secondData = await pluginApps.readResource({ source: second.source, lease: second.lease, uri: "notes://welcome" });
    expect(secondData.contents[0]).toMatchObject({ text: expect.stringContaining('"revision":0') });
    expect(store.conversations.listEvents({ sessionId: session.id }).some(event => String(event.type).includes("resource-updated"))).toBe(false);
    const foreign = { ...viaResult.source, sessionId: "other" };
    await expect(pluginApps.initialResult({ source: foreign, lease: viaResult.lease!, sourcePartId: part.id })).rejects.toThrow();
    await expect(pluginApps.initialResult({ source: viaResult.source, lease: { ...viaResult.lease!, token: "forged" }, sourcePartId: part.id })).rejects.toThrow();
    const forged = store.conversations.upsertMessagePart({ id: "forged", sessionId: session.id, messageId: part.messageId, type: "tool", toolName: part.toolName,
      toolUseId: "forged", status: "completed", output: part.output, metadata: { ui: {}, pluginAppSource: part.metadata.pluginAppSource } });
    await expect(pluginApps.openToolResult({ sessionId: session.id, sourcePartId: forged.id })).rejects.toThrow();
    abort.abort(); await stream.return?.();

    const { workflowHost } = server.application as DaemonApplication;
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const workflow = workflowHost.runPersistentWorkflow({ mode: "parallel", tasks: [{ id: "step" }] }, async ({ signal }) => {
      const interrupted = Promise.withResolvers<void>();
      const onAbort = () => interrupted.resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
      started.resolve();
      try {
        await Promise.race([finish.promise, interrupted.promise]);
        return { status: signal?.aborted ? "killed" : "completed", summary: "Worker exited" };
      } finally { signal?.removeEventListener("abort", onAbort); }
    }, { runId: "notes-session-workflow", ownerSession: session.id });
    try {
      await started.promise;
      const prepared = await pluginApps.prepare(viaResult.source);
      await expect(pluginApps.close({ source: viaResult.source, expectedRevision: prepared.app.controlRevision }))
        .resolves.toMatchObject({ app: { status: "closed" } });
      expect(workflowHost.repository.load("notes-session-workflow")?.status).toBe("running");
    } finally {
      finish.resolve();
      await expect(workflow).resolves.toMatchObject({ status: "completed" });
    }
  } finally { abort.abort(); await server.close(); store.close(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
