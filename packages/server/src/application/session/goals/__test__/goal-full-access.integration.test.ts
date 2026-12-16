import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { ModelRequestFailure, type StreamMessageParams, type StreamingMessageClient, type ToolExecutionResult } from "@vykor/agent-contracts";
import { SessionStore } from "@vykor/services";
import { DaemonApplication } from "../../../daemon-application.js";

it("executes two automatic Goal continuations with the conversation's full-access authorization", async () => {
  // Sandboxed Windows permits atomic file replacement within the writable workspace.
  const directory = mkdtempSync(join(process.cwd(), ".test-goal-full-access-"));
  for (let index = 1; index <= 3; index++) writeFileSync(join(directory, `turn-${index}.txt`), "before");
  const store = new SessionStore({ path: join(directory, "sessions.db") });
  const approvals: string[] = [];
  const results: ToolExecutionResult[] = [];
  let turn = 0;
  const client: StreamingMessageClient = { async *streamMessage({ messages }) {
    const userIndex = messages.map(message => message.type).lastIndexOf("user");
    const currentResults = messages.slice(userIndex + 1).filter(message => message.type === "tool_result");
    if (currentResults.length === 0) {
      turn++;
      yield { type: "tool_use_start", toolUse: { type: "tool_use", id: `goal-write-${turn}`, name: "Write",
        input: { file_path: join(directory, `turn-${turn}.txt`), content: `completed turn ${turn}` } } };
      yield { type: "complete", stopReason: "tool_use" };
    } else if (turn >= 3 && !currentResults.some(result => result.toolUseId === "goal-complete")) {
      yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "goal-complete", name: "GoalUpdate",
        input: { status: "completed", reason: "All three assigned files were written." } } };
      yield { type: "complete", stopReason: "tool_use" };
    } else {
      yield { type: "text_delta", delta: `Finished file ${turn}.` };
      yield { type: "complete", stopReason: "end_turn" };
    }
  } };
  const app = new DaemonApplication({ store,
    // Only this conversation has full access. A reload from the host default would ask.
    settings: { model: "offline", apiFormat: "openai", maxTurns: 5, permission: { mode: "ask" },
      sandbox: { enabled: false }, plugins: { enabled: false }, memory: { enabled: false, sessionMemoryEnabled: false } },
    createAgent: async ({ options }) => {
      const agent = await createDefaultNodeAgent({ ...options, client,
        capabilityOverrides: { ...options.capabilityOverrides, terminal: false, backgroundShell: false, memory: false },
        effects: { ...options.effects, requestPermission: async request => {
          approvals.push(request.toolName);
          return { status: "denied" };
        } },
        onEvent: async event => {
          if (event.type === "tool.completed") results.push(event.data.result);
          await options.onEvent?.(event);
        },
      });
      return { agent, host: agent.host };
    }, log: () => {},
  });
  try {
    await app.ready();
    const session = app.commands.createSession({ cwd: directory, model: "offline", metadata: {
      runtime: { model: "offline", approvalMode: "full_access", workMode: "execute" },
    } });
    const goal = await app.goals.create(session.id, { requestId: "full-access-goal", objective: "Write three assigned files.", maxAutoTurns: 2 });
    await vi.waitFor(() => expect(store.goals.getGoal(goal.id)?.status).toBe("completed"), { timeout: 10_000 });
    const runs = store.runs.listGoalRuns(goal.id).sort((left, right) => left.createdAt - right.createdAt);
    expect(runs).toHaveLength(3);
    expect(runs.map(run => ({ sessionId: run.sessionId, status: run.status, kind: run.metadata.goalRunKind }))).toEqual([
      { sessionId: session.id, status: "completed", kind: "initial" },
      { sessionId: session.id, status: "completed", kind: "continuation" },
      { sessionId: session.id, status: "completed", kind: "continuation" },
    ]);
    expect(store.conversations.listInputs(session.id)).toHaveLength(3);
    expect(approvals).toEqual([]);
    expect(store.permissions.list({ sessionId: session.id })).toEqual([]);
    expect(results.filter(result => result.toolName === "Write")).toHaveLength(3);
    expect(results.filter(result => result.isError)).toEqual([]);
    for (let index = 1; index <= 3; index++)
      expect(readFileSync(join(directory, `turn-${index}.txt`), "utf8")).toBe(`completed turn ${index}`);
  } finally {
    await app.close();
    store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it("restores durable model history after a failed hidden Goal continuation without closing the Agent", async () => {
  const directory = mkdtempSync(join(process.cwd(), ".test-goal-provider-failure-"));
  const store = new SessionStore({ path: join(directory, "sessions.db") });
  const requests: StreamMessageParams[] = [];
  const hidden = "继续推进完整目标，依据当前状态检查已做工作并执行下一步。";
  const objective = "Review the sample project.";
  const notes = "Previously attached project notes remain available.";
  const initialFile = join(directory, "initial.txt");
  writeFileSync(initialFile, "before");
  let agentsCreated = 0;
  const client: StreamingMessageClient = { async *streamMessage(request) {
    requests.push(request);
    if (request.messages.at(-1)?.content === hidden) {
      throw new ModelRequestFailure("Fixture provider failure", { kind: "invalid_request", phase: "request", retryable: false });
    }
    if (request.messages.at(-1)?.content === objective) {
      yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "initial-goal-work", name: "Write",
        input: { file_path: initialFile, content: "Initial Goal work." } } };
      yield { type: "complete", stopReason: "tool_use" };
      return;
    }
    yield { type: "text_delta", delta: "Visible model reply." };
    yield { type: "complete", stopReason: "end_turn" };
  } };
  const app = new DaemonApplication({
    store, log: () => {},
    settings: { model: "offline", apiFormat: "openai", maxTurns: 5, permission: { mode: "ask" }, sandbox: { enabled: false },
      plugins: { enabled: false }, memory: { enabled: false, sessionMemoryEnabled: false } },
    createAgent: async ({ options }) => {
      agentsCreated++;
      const agent = await createDefaultNodeAgent({ ...options, client });
      return { agent, host: agent.host };
    },
  });
  try {
    await app.ready();
    const session = app.commands.createSession({ cwd: directory, model: "offline", metadata: {
      runtime: { model: "offline", approvalMode: "full_access", workMode: "execute" },
    } });
    const attachment = await app.attachments.import({ displayName: "notes.txt", content: new Blob([notes]).stream() });
    const attachedPrompt = await app.interactions.admitPrompt(session.id, {
      content: "Keep these project notes.", attachments: [{ assetId: attachment.id }],
    });
    await expect(app.runControl.awaitRun(session.id, attachedPrompt.run!.id)).resolves.toMatchObject({ status: "completed" });
    const goal = await app.goals.create(session.id, { requestId: "failed-continuation", objective, maxAutoTurns: 1 });
    await vi.waitFor(() => expect(store.goals.getGoal(goal.id)).toMatchObject({ status: "paused", stopReason: { code: "run_error" } }));
    const failed = store.runs.listGoalRuns(goal.id).find(run => run.metadata.goalRunKind === "continuation");
    expect(failed).toMatchObject({ status: "failed", error: "Fixture provider failure" });
    expect(store.conversations.listMessages(session.id).some(message => message.inputId === failed?.inputId)).toBe(false);

    const followUp = await app.interactions.admitPrompt(session.id, { content: "Start a separate request." });
    await expect(app.runControl.awaitRun(session.id, followUp.run!.id)).resolves.toMatchObject({ status: "completed" });
    const messages = requests.at(-1)?.messages;
    expect(JSON.stringify(messages)).toContain("Visible model reply.");
    expect(JSON.stringify(messages)).toContain(notes);
    expect(JSON.stringify(messages)).toContain("Start a separate request.");
    expect(JSON.stringify(messages)).not.toContain(hidden);
    expect(agentsCreated).toBe(1);
    expect(store.runs.getRun(failed!.id)).toMatchObject({ status: "failed", error: "Fixture provider failure" });
  } finally {
    await app.close();
    store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
