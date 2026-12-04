import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StreamingMessageClient } from "@vykor/agent-contracts";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import type { Settings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, getSessionStorage, PROTOCOL_VERSION_HEADER, type SessionStateSnapshot } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

const token = "handoff-instance";
const origin = "vykor-desktop://app";
const title = "Review the release notes";
const instruction = "Check release-notes.md against the project and report missing entries.";
const previousText = "Private detail retained in the source conversation.";
const userRequest = "Open a separate conversation for the release notes review and start the task there.";
const resultText = "Release notes checked.";
const sourceWritePrompt = "Write the review outline in this source conversation.";
const sourceFile = "approved-source-outline.txt";
const targetFile = "approved-note.txt";
const projectedTarget = { sessionId: expect.any(String), inputId: expect.any(String), runId: expect.any(String) };

async function fixture(options: { write?: boolean; worktree?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "vk-handoff-"));
  const cwd = join(root, "project");
  const sourceId = "ordinary-" + randomUUID();
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  let handoffRequested = false;
  let sourceWriteRequested = false;
  let targetWriteRequested = false;
  const advertisedTools: boolean[] = [];
  const targetInputs: unknown[] = [];
  if (options.worktree) vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  const settings: Settings = {
    model: "test-model", apiFormat: "openai", maxTurns: 5,
    permission: { mode: "ask", autoApproveTools: ["SessionHandoff"] },
    plugins: { enabled: false }, memory: { enabled: false }, sandbox: { enabled: false },
  };
  const server = new VykorHttpServer({
    token, storePath: join(root, "sessions.db"), settings, logger: () => {},
    async createAgent(context) {
      const isSource = context.session.id === sourceId;
      const client: StreamingMessageClient = {
        async *streamMessage(params) {
          if (isSource) {
            const advertised = params.tools?.some(tool => tool.name === "SessionHandoff") ?? false;
            advertisedTools.push(advertised);
            const hasUserText = (text: string) => params.messages.some(message => message.type === "user" &&
              JSON.stringify(message).includes(text));
            if (options.write && !sourceWriteRequested && hasUserText(sourceWritePrompt)) {
              sourceWriteRequested = true;
              yield { type: "tool_use_start", toolUse: {
                type: "tool_use", id: "write-before-handoff", name: "Write",
                input: { file_path: join(context.session.cwd, sourceFile), content: "Review outline." },
              } };
              yield { type: "complete", stopReason: "tool_use" };
              return;
            }
            if (!handoffRequested && hasUserText(userRequest)) {
              handoffRequested = true;
              if (advertised) {
                yield {
                  type: "tool_use_start",
                  toolUse: {
                    type: "tool_use", id: "handoff", name: "SessionHandoff",
                    input: { title, instruction, ...(options.worktree ? { location: "worktree" } : {}) },
                  },
                };
                yield { type: "complete", stopReason: "tool_use" };
                return;
              }
            }
          } else {
            targetInputs.push(structuredClone(params.messages.filter(message => message.type === "user")));
            if (options.write && !targetWriteRequested) {
              targetWriteRequested = true;
              yield { type: "tool_use_start", toolUse: {
                type: "tool_use", id: "write-after-handoff", name: "Write",
                input: { file_path: join(context.session.cwd, targetFile), content: resultText },
              } };
              yield { type: "complete", stopReason: "tool_use" };
              return;
            }
          }
          yield { type: "text_delta", delta: isSource ? "Source conversation continues." : resultText };
          yield { type: "complete", stopReason: "end_turn" };
        },
      };
      const agent = await createDefaultNodeAgent({ ...context.options, client });
      return { agent, host: agent.host };
    },
  });
  const request = (path: string, body?: object, access?: { token?: string; headers?: Record<string, string> }) =>
    server.app.request(path, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: {
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        authorization: `Bearer ${access?.token ?? token}`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(access ? access.headers : document?.headers),
      },
    });
  const awaitRun = async (sessionId: string, runId: string) => {
    try {
      return await server.application.runControl.awaitRun(sessionId, runId, { timeoutMs: 15_000 });
    } catch (error) {
      const run = server.store.runs.getRun(runId);
      const pending = server.application.permissions.listRequests({ sessionId, status: "pending" });
      throw new Error(`Could not settle ${sessionId === sourceId ? "source" : "target"} run ${runId} (${run?.status ?? "missing"}); pending tools: ${pending.map(item => item.toolName).join(", ")}`, { cause: error });
    }
  };
  const admit = async (text: string, access?: { token?: string; headers?: Record<string, string> }, id = "ordinary-" + randomUUID()) => {
    const response = await request(`/sessions/${sourceId}/prompts`, {
      id, libraryID: server.store.libraryId,
      delivery: "queue", items: [{ type: "text", text }],
    }, access);
    const body = await response.json() as { runID: string; sessionID: string };
    expect(response.status, JSON.stringify(body)).toBe(202);
    expect(body).toMatchObject({ sessionID: sourceId, runID: expect.any(String) });
    return body.runID;
  };
  const submit = async (...args: Parameters<typeof admit>) => {
    const runId = await admit(...args);
    expect(await awaitRun(sourceId, runId)).toMatchObject({ status: "completed" });
    return runId;
  };
  const sidebar = async () => {
    const response = await request("/sessions");
    expect(response.status).toBe(200);
    return (await response.json() as { sessions: Array<{ id: string }> }).sessions.map(session => session.id);
  };
  const handoffPart = () => server.store.conversations.listMessageParts(sourceId)
    .find(part => part.type === "tool" && part.toolName === "SessionHandoff");
  const retry = (partId: string) => request(`/sessions/${sourceId}/handoff-retry`, {
    libraryID: server.store.libraryId, partId,
  });
  const close = async () => {
    try {
      try { await document?.close(); } finally { await server.close(); }
    } finally {
      if (options.worktree) vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  };
  try {
    mkdirSync(cwd);
    if (options.worktree) {
      git("init");
      writeFileSync(join(cwd, "release-notes.md"), "Committed release notes.");
      git("add", "release-notes.md");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial notes");
      writeFileSync(join(cwd, "release-notes.md"), "Uncommitted source change.");
    }
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(cwd);
    document = await openDesktopDocument(url, token, origin, [project.id]);
    const created = await request("/sessions", {
      id: sourceId, libraryID: server.store.libraryId, projectId: project.id, location: "current", permissionMode: "ask",
    });
    expect(created.status, await created.text()).toBe(201);
    return { admit, advertisedTools, awaitRun, close, cwd, git, handoffPart, project, request, retry, server, sidebar, sourceId, submit, targetInputs };
  } catch (error) {
    await close();
    throw error;
  }
}

type TestFixture = Awaited<ReturnType<typeof fixture>>;
type Receipt = { sessionId: string; inputId: string; runId: string };

function readReceipt(f: TestFixture): Receipt {
  const receipt = f.handoffPart()?.metadata.sessionHandoff;
  expect(receipt).toMatchObject(projectedTarget);
  return receipt as unknown as Receipt;
}

it("hands a stand-alone instruction to a new project conversation via the ordinary Desktop run", async () => {
  const f = await fixture();
  try {
    await f.submit(previousText);
    const sourceInputId = "ordinary-" + randomUUID();
    const sourceRunId = await f.submit(userRequest, undefined, sourceInputId);

    const target = readReceipt(f);
    expect(target.sessionId).not.toBe(f.sourceId);
    const targetRun = await f.awaitRun(target.sessionId, target.runId);
    expect(targetRun, JSON.stringify(targetRun)).toMatchObject({ status: "completed", output: resultText });
    const targetSession = f.server.store.sessions.get(target.sessionId);
    expect(targetSession).toMatchObject({
      title, projectId: f.project.id, cwd: f.cwd,
      metadata: { sessionHandoffSource: { sessionId: f.sourceId, inputId: target.inputId } },
    });
    expect(getSessionStorage(targetSession!)).toBe("sqlite");
    expect(targetSession?.parentId).toBeUndefined();
    expect(f.server.store.conversations.listInputs(target.sessionId)).toMatchObject([
      { id: target.inputId, items: [{ type: "text", text: instruction }] },
    ]);
    expect(f.server.store.conversations.listMessages(target.sessionId).filter(message => message.role === "user")).toHaveLength(1);
    expect(JSON.stringify(f.targetInputs)).toContain(instruction);
    expect(JSON.stringify(f.targetInputs)).not.toContain(previousText);
    const visibleTarget = await f.request(`/sessions/${target.sessionId}/state?partView=summary`);
    expect(visibleTarget.status).toBe(200);
    expect(await visibleTarget.json()).toMatchObject({
      session: { metadata: { sessionHandoffSource: { sessionId: f.sourceId, inputId: target.inputId } } },
    });
    const visibleSource = await f.request(`/sessions/${f.sourceId}/state?partView=summary`);
    expect(visibleSource.status).toBe(200);
    expect(await visibleSource.json()).toMatchObject({
      parts: expect.arrayContaining([
        expect.objectContaining({ toolName: "SessionHandoff", metadata: expect.objectContaining({ sessionHandoff: target }) }),
      ]),
    });

    expect(await f.submit(userRequest, undefined, sourceInputId)).toBe(sourceRunId);
    expect((await f.sidebar()).sort()).toEqual([f.sourceId, target.sessionId].sort());
    expect(f.server.store.runs.listRuns(target.sessionId).map(run => run.id)).toEqual([target.runId]);
  } finally {
    await f.close();
  }
});

it("retries dispatch of the committed first Run after the original dispatch throws", async () => {
  const f = await fixture();
  const dispatch = vi.spyOn(f.server.application.runAdmission, "dispatchPersistedRun")
    .mockImplementationOnce(() => { throw new Error("Fixture interrupted dispatch"); });
  try {
    await f.submit(userRequest);
    const target = readReceipt(f);
    expect(f.handoffPart()?.metadata.executionState).toBe("unknown");
    expect(f.server.store.runs.getRun(target.runId)?.status).toBe("pending");

    const response = await f.retry(f.handoffPart()!.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ handoff: target });
    expect(await f.awaitRun(target.sessionId, target.runId)).toMatchObject({ status: "completed" });
    expect(f.server.store.conversations.listInputs(target.sessionId).map(input => input.id)).toEqual([target.inputId]);
    expect(f.server.store.runs.listRuns(target.sessionId).map(run => run.id)).toEqual([target.runId]);
  } finally {
    dispatch.mockRestore();
    await f.close();
  }
});

it("rolls back an uncommitted handoff and retries with the saved session and input identities", async () => {
  const f = await fixture();
  const transactions = f.server.store.conversationTransactions;
  const admitPrompt = transactions.admitPromptWithRun.bind(transactions);
  let failTarget = true;
  const fault = vi.spyOn(transactions, "admitPromptWithRun").mockImplementation((input, isolation) => {
    if (input.prompt.sessionId !== f.sourceId && failTarget) {
      failTarget = false;
      throw new Error("Fixture interrupted the first target commit.");
    }
    return admitPrompt(input, isolation);
  });
  try {
    await f.submit(userRequest);
    const part = f.handoffPart();
    expect(part?.metadata.sessionHandoff).toEqual({ sessionId: expect.any(String), inputId: expect.any(String) });
    const saved = part!.metadata.sessionHandoff as unknown as Omit<Receipt, "runId">;
    expect(f.server.store.sessions.get(saved.sessionId)).toBeUndefined();
    expect(f.server.store.conversations.getInput(saved.inputId)).toBeUndefined();
    expect(f.targetInputs).toEqual([]);
    expect(await f.sidebar()).toEqual([f.sourceId]);

    const attempts = await Promise.all([f.retry(part!.id), f.retry(part!.id)]);
    const target = readReceipt(f);
    expect(target).toMatchObject(saved);
    for (const response of attempts) {
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ handoff: target });
    }
    expect(await f.awaitRun(target.sessionId, target.runId)).toMatchObject({ status: "completed", output: resultText });
    expect(f.server.store.runs.listRuns(target.sessionId).map(run => run.id)).toEqual([target.runId]);
    expect(f.server.store.conversations.listInputs(target.sessionId).map(input => input.id)).toEqual([saved.inputId]);
    expect(f.server.store.conversations.listMessages(target.sessionId).filter(message => message.role === "user")).toHaveLength(1);
  } finally {
    fault.mockRestore();
    await f.close();
  }
});

it("requires the target's own ordinary approval even after a Write was approved at the source", async () => {
  const f = await fixture({ write: true });
  try {
    const waitForWrite = (sessionId: string, runId: string) => vi.waitFor(async () => {
      const response = await f.request(`/sessions/${sessionId}/state`);
      expect(response.status).toBe(200);
      const state = await response.json() as SessionStateSnapshot;
      const found = state.permissions.find(item => item.status === "pending" && item.toolName === "Write" && item.runId === runId);
      expect(found).toBeDefined();
      return found!;
    }, { timeout: 5_000 });
    const approve = (id: string, sessionID: string, runID: string) => f.request(`/permissions/${id}/reply`, {
      libraryID: f.server.store.libraryId, sessionID, runID, status: "approved", decision: "once",
    });
    const sourceRun = await f.admit(sourceWritePrompt);
    const sourcePermission = await waitForWrite(f.sourceId, sourceRun);
    expect(existsSync(join(f.cwd, sourceFile))).toBe(false);
    expect((await approve(sourcePermission.id, f.sourceId, sourceRun)).status).toBe(200);
    expect(await f.awaitRun(f.sourceId, sourceRun)).toMatchObject({ status: "completed" });
    expect(readFileSync(join(f.cwd, sourceFile), "utf8")).toBe("Review outline.");

    await f.submit(userRequest);
    const target = readReceipt(f);
    const file = join(f.cwd, targetFile);
    const permission = await waitForWrite(target.sessionId, target.runId);
    expect(existsSync(file)).toBe(false);
    expect((await approve(permission.id, f.sourceId, target.runId)).status).toBe(403);
    expect(existsSync(file)).toBe(false);
    const approved = await approve(permission.id, target.sessionId, target.runId);
    expect(approved.status, await approved.text()).toBe(200);
    expect(await f.awaitRun(target.sessionId, target.runId)).toMatchObject({ status: "completed", output: resultText });
    expect(readFileSync(file, "utf8")).toBe(resultText);
    expect(f.server.store.conversations.listMessageParts(target.sessionId)
      .filter(part => part.type === "tool" && part.toolName === "Write")).toMatchObject([{ status: "completed" }]);
  } finally {
    await f.close();
  }
});

it("uses a separate Git checkout only when the handoff explicitly requests a worktree", async () => {
  const f = await fixture({ worktree: true });
  try {
    await f.submit(userRequest);
    const target = readReceipt(f);
    expect(await f.awaitRun(target.sessionId, target.runId)).toMatchObject({ status: "completed" });
    const targetSession = f.server.store.sessions.get(target.sessionId);
    expect(targetSession).toMatchObject({ projectId: f.project.id, metadata: {
      sessionHandoffSource: { sessionId: f.sourceId, inputId: target.inputId },
    } });
    const targetCwd = targetSession!.cwd;
    expect(targetCwd).not.toBe(f.cwd);
    expect(f.git("worktree", "list", "--porcelain")).toContain(targetCwd.replace(/\\/g, "/"));
    expect(readFileSync(join(targetCwd, "release-notes.md"), "utf8")).toBe("Committed release notes.");
    expect(readFileSync(join(f.cwd, "release-notes.md"), "utf8")).toBe("Uncommitted source change.");
  } finally {
    await f.close();
  }
});

it.each([
  { name: "prompt-only", operations: ["prompt"] },
  { name: "may create", operations: ["prompt", "create"] },
])("withholds the handoff tool from a Web token ($name)", async ({ operations }) => {
  const f = await fixture();
  try {
    const granted = await f.request("/session-access", {
      projectIds: [f.project.id], operations, origin: "http://127.0.0.1:44100",
    }, {});
    expect(granted.status).toBe(201);
    const scoped = await granted.json() as { token: string };
    await f.submit(userRequest, { ...scoped, headers: { origin: "http://127.0.0.1:44100" } });
    expect(f.advertisedTools).toEqual([false]);
    expect(f.handoffPart()).toBeUndefined();
    expect(f.server.store.sessions.list({ projectId: f.project.id }).map(session => session.id)).toEqual([f.sourceId]);
  } finally {
    await f.close();
  }
});

it("reports a deleted target on retry without recreating or executing it", async () => {
  const f = await fixture();
  try {
    await f.submit(userRequest);
    const target = readReceipt(f);
    expect(await f.awaitRun(target.sessionId, target.runId)).toMatchObject({ status: "completed" });
    const deleted = await f.request(`/sessions/${target.sessionId}/remove`, { libraryID: f.server.store.libraryId });
    expect(deleted.status, await deleted.text()).toBe(200);

    const retry = await f.retry(f.handoffPart()!.id);
    expect(retry.status).toBe(410);
    expect(await retry.json()).toMatchObject({ code: "session_handoff_deleted" });
    expect(await f.sidebar()).toEqual([f.sourceId]);
    expect(f.server.store.conversations.getInput(target.inputId)).toBeUndefined();
    expect(f.targetInputs).toHaveLength(1);
  } finally {
    await f.close();
  }
});
