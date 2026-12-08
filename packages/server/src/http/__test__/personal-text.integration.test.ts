import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StreamingMessageClient } from "@vykor/agent-contracts";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { withSettingsFileLock, type Settings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

const token = "personal-memory-test-host";
const origin = "vykor-desktop://app";
const original = "I normally use PowerShell.";
const replacement = "I normally use Bash.";
const editRequest = "Change my saved shell from PowerShell to Bash.";
const removeRequest = "Forget the original shell preference.";
const addRequest = "Remember that I prefer short checklists.";
const newPreference = "I prefer short checklists.";
const toolName = "EditPersonalMemory";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "vykor-personal-text-integration-"));
  const config = join(root, "config");
  const cwd = join(root, "project");
  const userFile = join(config, "USER.md");
  const sessionID = randomUUID();
  vi.stubEnv("VYKOR_CONFIG_DIR", config);
  const requests: Array<{ system: string; tools: string[]; messages: string }> = [];
  const settings: Settings = {
    model: "test-model", apiFormat: "openai", maxTurns: 6, permission: { mode: "ask" },
    plugins: { enabled: false }, memory: { enabled: false }, sandbox: { enabled: false },
    systemPrompt: "Retired workbench text.",
  };
  const server = new VykorHttpServer({
    token, settings, storePath: join(root, "sessions.db"), deferBackgroundActivation: true, logger: () => {},
    async createAgent(context) {
      let lastRequest = "";
      const client: StreamingMessageClient = {
        async *streamMessage(params) {
          const messages = JSON.stringify(params.messages);
          const tools = params.tools?.map(tool => tool.name) ?? [];
          requests.push({ messages, system: String(params.system), tools });
          const userMessages = params.messages.filter(message => message.type === "user");
          const latest = JSON.stringify(userMessages.at(-1));
          const command = latest?.includes(editRequest) ? "replace" :
            latest?.includes(removeRequest) ? "remove" : latest?.includes(addRequest) ? "add" : undefined;
          const identity = JSON.stringify(userMessages);
          if (command && lastRequest !== identity) {
            lastRequest = identity;
            if (tools.includes(toolName)) {
              yield { type: "tool_use_start", toolUse: {
                type: "tool_use", id: "personal-" + randomUUID(), name: toolName,
                input: command === "add" ? { operation: command, content: newPreference } : {
                  operation: command, previousContent: original, ...(command === "replace" ? { content: replacement } : {}),
                },
              } };
              yield { type: "complete", stopReason: "tool_use" };
              return;
            }
          }
          yield { type: "text_delta", delta: "Done." };
          yield { type: "complete", stopReason: "end_turn" };
        },
      };
      const agent = await createDefaultNodeAgent({ ...context.options, client });
      return { agent, host: agent.host };
    },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  const call = (path: string, method = "GET", body?: object, headers: Record<string, string> = document?.headers ?? {}) =>
    server.app.request(path, {
      method, ...(body && { body: JSON.stringify(body) }),
      headers: { authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...(body && { "content-type": "application/json" }), ...headers },
    });
  const libraryID = server.store.libraryId;
  const close = async () => {
    try {
      await document?.close().catch(() => undefined);
      await server.close();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    await mkdir(config);
    await mkdir(cwd);
    await writeFile(userFile, original + "\n");
    await writeFile(join(config, "SOUL.md"), "Legacy personality.\n");
    await writeFile(join(cwd, "AGENTS.md"), "Project rules.");
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(cwd);
    // Seed the historical record on the storage boundary. Execution still goes through the real HTTP entry point.
    server.store.sessions.create({ id: sessionID, projectId: project.id, cwd, model: settings.model,
      metadata: { runtime: { model: settings.model, approvalMode: "ask", replyStyle: "direct" } } });
    document = await openDesktopDocument(url, token, origin, [project.id]);
    return {
      call, close, server, libraryID, project, sessionID, requests, userFile,
      disconnect: document.close,
      admit: async (text: string, headers?: Record<string, string>) => {
        const response = await call(`/sessions/${sessionID}/prompts`, "POST", {
          libraryID, id: "ordinary-" + randomUUID(), items: [{ type: "text", text }],
        }, headers);
        const receipt = await response.json() as { runID: string };
        expect(response.status, JSON.stringify(receipt)).toBe(202);
        return receipt.runID;
      },
      finish: (runID: string) => server.application.runControl.awaitRun(sessionID, runID, { timeoutMs: 12_000 }),
      waitForPermission: (runID: string) => vi.waitFor(() => {
        const found = server.application.permissions.listRequests({ sessionId: sessionID, status: "pending" })
          .find(request => request.runId === runID && request.toolName === toolName);
        expect(found).toBeDefined();
        return found!;
      }, { timeout: 7_000 }),
      approve: (runID: string, permission: string) => call(`/permissions/${permission}/reply`, "POST",
        { libraryID, sessionID, runID, status: "approved", decision: "once" }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it("migrates and clears global instructions, restores an old session, and reads edits in later model requests", async () => {
  const f = await fixture();
  try {
    const globalPath = "/settings/global-instructions";
    const memoryPath = "/settings/personal-memory";
    const global = await (await f.call(globalPath)).json() as { revision: string; content: string };
    expect(global).toMatchObject({ source: "legacy", content: "Legacy personality.\n" });
    const migration = await f.call(globalPath, "PATCH", { content: global.content, expectedRevision: global.revision });
    expect(migration.status).toBe(200);
    const saved = await migration.json() as { revision: string };
    expect(await (await f.call(globalPath, "PATCH", { content: "", expectedRevision: saved.revision })).json()).toMatchObject({ source: "global", content: "" });
    const originalSnapshot = await (await f.call(memoryPath)).json() as { revision: string };

    const run = await f.admit(editRequest);
    const permission = await f.waitForPermission(run);
    expect(await readFile(f.userFile, "utf8")).toBe(original + "\n");
    expect((await f.approve(run, permission.id)).status).toBe(200);
    expect(await f.finish(run)).toMatchObject({ status: "completed" });
    expect(await readFile(f.userFile, "utf8")).toBe(replacement + "\n");
    expect(f.requests[0]?.system).toContain(original);
    expect(f.requests[0]?.system).toContain("Project rules.");
    expect(f.requests[0]?.system).not.toContain("Retired workbench text.");
    expect(f.requests[0]?.system).not.toContain("Legacy personality.");
    expect(f.requests.find(request => request.messages.includes("Updated the personal memory."))?.system).toContain(replacement);
    expect((await f.call(memoryPath, "PATCH", { content: "stale draft", expectedRevision: originalSnapshot.revision })).status).toBe(409);

    const latest = await (await f.call(memoryPath)).json() as { revision: string };
    expect((await f.call(memoryPath, "PATCH", { content: original + "\n", expectedRevision: latest.revision })).status).toBe(200);
    const remove = await f.admit(removeRequest);
    const approval = await f.waitForPermission(remove);
    expect((await f.approve(remove, approval.id)).status).toBe(200);
    expect(await f.finish(remove)).toMatchObject({ status: "completed" });
    expect(await readFile(f.userFile, "utf8")).toBe("");
    const afterRemoval = f.requests.find(request => request.messages.includes("Removed the personal memory."));
    expect(afterRemoval?.system).toContain("Project rules.");
    expect(afterRemoval?.system).not.toContain(original);

    const latestMessage = f.server.store.conversations.listMessages(f.sessionID).filter(message => message.role === "user").at(-1)!;
    const edited = await f.call(`/sessions/${f.sessionID}/prompts/latest/edit`, "POST", {
      libraryID: f.libraryID, id: randomUUID(), sourceMessageId: latestMessage.id,
      items: [{ type: "text", text: addRequest }],
    });
    const receipt = await edited.json() as { run: { id: string } };
    expect(edited.status, JSON.stringify(receipt)).toBe(202);
    const added = receipt.run.id;
    const addApproval = await f.waitForPermission(added);
    expect((await f.approve(added, addApproval.id)).status).toBe(200);
    expect(await f.finish(added)).toMatchObject({ status: "completed" });
    expect(await readFile(f.userFile, "utf8")).toBe(newPreference + "\n");
    expect(f.requests.find(request => request.messages.includes("Added the personal memory."))?.system).toContain(newPreference);
  } finally { await f.close(); }
}, 30_000);

it("withholds personal memory editing from third-party grants and scheduled Runs", async () => {
  const f = await fixture();
  try {
    const grant = await f.call("/session-access", "POST", { projectIds: [f.project.id], operations: ["prompt"] }, {});
    expect(grant.status).toBe(201);
    const { token } = await grant.json() as { token: string };
    const app = { authorization: `Bearer ${token}` };
    expect((await f.call("/settings/personal-memory", "GET", undefined, app)).status).toBe(403);
    expect(await f.finish(await f.admit(editRequest, app))).toMatchObject({ status: "completed" });
    const scheduled = await f.server.application.interactions.admitPrompt(f.sessionID, {
      items: [{ type: "text", text: removeRequest }],
      scheduledRun: { id: "scheduled-run", taskId: "scheduled-task", scheduledFor: Date.now() },
    });
    expect(await f.finish(scheduled.run!.id)).toMatchObject({ status: "completed" });
    expect(f.requests.length).toBeGreaterThanOrEqual(2);
    expect(f.requests.every(request => !request.tools.includes(toolName))).toBe(true);
    expect(await readFile(f.userFile, "utf8")).toBe(original + "\n");
  } finally { await f.close(); }
}, 30_000);

it("accepts the personal-memory approval only from a trusted connection", async () => {
  const f = await fixture();
  try {
    const grant = await f.call("/session-access", "POST", { projectIds: [f.project.id], operations: ["permission.reply"] }, {});
    expect(grant.status).toBe(201);
    const app = await grant.json() as { token: string };
    const runID = await f.admit(editRequest);
    const approval = await f.waitForPermission(runID);
    const reply = { libraryID: f.libraryID, sessionID: f.sessionID, runID, status: "approved", decision: "once" };
    const path = `/permissions/${approval.id}/reply`;
    expect((await f.call(path, "POST", reply, { authorization: `Bearer ${app.token}` })).status).toBe(403);
    expect((await f.call(path, "POST", reply, { "sec-fetch-site": "same-origin" })).status).toBe(403);
    expect(await readFile(f.userFile, "utf8")).toBe(original + "\n");
    expect((await f.approve(runID, approval.id)).status).toBe(200);
    expect(await f.finish(runID)).toMatchObject({ status: "completed" });
    expect(await readFile(f.userFile, "utf8")).toBe(replacement + "\n");
  } finally { await f.close(); }
}, 30_000);

it("retains a trusted user message's personal-memory authorization while a Goal is active", async () => {
  const f = await fixture();
  try {
    // Prepare an active Goal, then exercise admission and the permission flow over HTTP.
    const goal = f.server.store.goals.createGoal({ sessionId: f.sessionID, objective: "Review the docs.", maxAutoTurns: 0 });
    const runID = await f.admit(editRequest);
    const approval = await f.waitForPermission(runID);
    expect(f.server.store.runs.getRun(runID)?.metadata).toMatchObject({ goalId: goal.id, goalRunKind: "user" });
    expect((await f.approve(runID, approval.id)).status).toBe(200);
    expect(await f.finish(runID)).toMatchObject({ status: "completed" });
    expect(await readFile(f.userFile, "utf8")).toBe(replacement + "\n");
  } finally { await f.close(); }
}, 30_000);

it.each(["disconnect", "steer"] as const)("refuses an approved write when the original source changes during it (%s)", async (mode) => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const holding = new Promise<void>(resolve => { release = resolve; });
  const locked = new Promise<void>(resolve => { entered = resolve; });
  const writer = withSettingsFileLock(async () => { entered(); await holding; }, { lockPath: f.userFile + ".lock" });
  try {
    await locked;
    const run = await f.admit(editRequest);
    const approval = await f.waitForPermission(run);
    expect((await f.approve(run, approval.id)).status).toBe(200);
    let steering: Promise<Response> | undefined;
    if (mode === "disconnect") {
      await f.disconnect();
      await vi.waitFor(async () => {
        expect((await f.call("/settings/personal-memory")).status).toBe(403);
      }, { timeout: 5_000 });
    } else {
      const id = "ordinary-" + randomUUID();
      steering = f.call(`/sessions/${f.sessionID}/prompts`, "POST", {
        id, libraryID: f.libraryID, delivery: "steer", expectedActiveRunId: run,
        items: [{ type: "text", text: "Continue without changing personal memory." }],
      });
      await vi.waitFor(() => expect(f.server.store.conversations.getInput(id)).toBeDefined(), { timeout: 5_000 });
    }
    release();
    await writer;
    if (steering) expect((await steering).status).toBe(202);
    expect(await f.finish(run)).toMatchObject({ status: "completed" });
    expect(await readFile(f.userFile, "utf8")).toBe(original + "\n");
  } finally {
    release();
    await writer;
    await f.close();
  }
}, 30_000);
