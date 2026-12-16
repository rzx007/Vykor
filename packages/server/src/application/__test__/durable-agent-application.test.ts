import { createFileReadTool } from "@vykor/tools";
import {hostedAgentFactory} from "../../../test-helpers/hosted-agent.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  createDefaultNodeAgent,
  createRunCapabilityView,
  type AgentCapabilitySnapshot,
  type VykorAgent,
} from "@vykor/agent-runtime";
import { ToolRegistry } from "@vykor/core";
import type { CompactContextProvider } from "@vykor/core";
import type { AgentEvent, AgentEventContext, AgentEventInput, AgentRunHandle, AgentRunResult, StreamingMessageClient, ToolDefinition } from "@vykor/agent-contracts";
import type { Message } from "@vykor/agent-contracts";
import { AttachmentBlobStore, getSessionMemoryContent, getSessionMemoryPath, LightOcrEngine, SessionStore } from "@vykor/services";

import type { CreateDaemonAgent } from "../../daemon/daemon-agent.js";
import { AttachmentService } from "../attachments/attachment-service.js";
import { ChannelApplicationService } from "../channel/channel-application-service.js";
import { DaemonApplication } from "../daemon-application.js";

const createEchoAgent: CreateDaemonAgent = async (context) => {
  let history: Message[] = [];
  let sequence = 0;
  let state: VykorAgent["state"] = "idle";
  const toolRegistry = new ToolRegistry();
  const capabilities: AgentCapabilitySnapshot = {
    terminal: { status: "disabled" },
    backgroundShell: { status: "disabled" },
    jobs: { status: "disabled" },
    memory: { status: "disabled" },
    childEnvironment: { status: "disabled" },
    workflowRepository: { status: "disabled" },
    schedules: { status: "disabled" },
  };

  const emit = async (
    input: AgentEventInput,
    eventContext: AgentEventContext,
  ): Promise<void> => {
    await context.options.onEvent?.({
      ...input,
      id: `event-${++sequence}`,
      sequence,
      occurredAt: new Date().toISOString(),
      context: eventContext,
    } as AgentEvent);
  };

  const agent: VykorAgent = {
    id: context.session.id,
    get state() {
      return state;
    },
    children: {
      get: () => undefined,
      getBySessionId: () => undefined,
      list: () => [],
    },
    createRunCapabilityView: (pluginIds) => createRunCapabilityView({ toolRegistry }, pluginIds),
    getPluginCandidates: () => [],
    validatePluginScope: async (candidates) => {
      if (candidates.length > 0) throw new Error("Echo test agent does not provide plugins");
    },
    subscribe: () => () => {},
    submitMessage(content, options = {}) {
      state = "running";
      const ids = options.ids!;
      const eventContext: AgentEventContext = {
        agentId: context.session.id,
        sessionId: context.session.id,
        inputId: ids.inputId,
        runId: ids.runId,
        traceId: ids.traceId,
      };
      let handle!: AgentRunHandle;
      const result = Promise.resolve().then(async (): Promise<AgentRunResult> => {
        const text = typeof content === "string" ? content : "";
        await emit(
          {
            type: "input.accepted",
            data: {
              content,
              delivery: options.delivery ?? "queue",
              ...(options.inputItems ? { inputItems: options.inputItems } : {}),
              ...(options.metadata ? { metadata: options.metadata } : {}),
            },
          },
          eventContext,
        );
        await emit({ type: "run.started", data: {} }, eventContext);
        await emit(
          { type: "output.text.delta", data: { delta: `echo: ${text}` } },
          eventContext,
        );
        await emit(
          { type: "run.completed", data: { output: `echo: ${text}` } },
          eventContext,
        );
        state = "idle";
        return {
          status: "completed",
          output: `echo: ${text}`,
          history,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      });
      handle = {
        id: ids.runId,
        inputId: ids.inputId,
        sessionId: context.session.id,
        traceId: ids.traceId,
        started: Promise.resolve({
          sessionId: context.session.id,
          inputId: ids.inputId,
          runId: ids.runId,
        }),
        result,
        steer: async () => {
          throw new Error("not used in this test");
        },
        interrupt: async () => {},
      };
      return handle;
    },
    async runMessage(content, options) {
      return await this.submitMessage(content, options).result;
    },
    runTool: async () => {
      throw new Error("Echo test agent does not execute tools");
    },
    getHistory: () => [...history],
    loadHistory: (messages) => {
      history = [...messages];
    },
    clear: () => {
      history = [];
    },
    setModel: () => {},
    updateConfiguration: async () => {
      throw new Error("Echo test agent does not support configuration updates");
    },
    setCompactContextProvider: () => {},
    compact: async () => ({
      history,
      beforeMessageCount: history.length,
      afterMessageCount: history.length,
    }),
    remember: async () => ({ skipped: true, writtenIds: [], titles: [] }),
    runChildForCompletedRun: async () => {
      throw new Error("Echo test agent does not spawn children");
    },
    getUsage: () => ({ inputTokens: 0, outputTokens: 0 }),
    getCapabilities: () => capabilities,
    inspect: () => ({
      model: context.session.model,
      tools: [],
      hooks: [],
      mcpServers: [],
      childBudget: {
        maxDepth: 0,
        maxActiveChildren: 0,
        maxTotalChildren: 0,
        activeChildren: 0,
        totalChildren: 0,
      },
      capabilities,
    }),
    listModelVisibleTools: () => [],
    close: async () => {
      state = "closed";
    },
  };
  return agent;
};

describe("DaemonApplication", () => {
  it("rejects ready on attachment recovery failure and still releases ownership on close", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-ready-recovery-"));
    const store = new SessionStore({ path: join(directory, "store.db") });
    const attachments = new AttachmentService({
      store: store.attachments,
      blobs: new AttachmentBlobStore({ root: join(directory, "attachments") }),
    });
    const recover = vi.spyOn(attachments, "recover").mockRejectedValueOnce(new Error("attachment recovery failed"));
    const application = new DaemonApplication({ store, attachments, settings: { model: "test" } as any, log: () => {} });
    await expect(application.ready()).rejects.toThrow("attachment recovery failed");
    await expect(application.close()).rejects.toThrow("attachment recovery failed");

    recover.mockResolvedValue({ failedImportIds: [], removedStagingNames: [], retainedStagingNames: [] });
    const replacement = new DaemonApplication({ store, attachments, settings: { model: "test" } as any, log: () => {} });
    await replacement.ready();
    await replacement.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  it("lets a real child Agent read its root attachment without authorizing another session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-child-attachment-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    let attachmentReadTool: ToolDefinition | undefined;
    const events: AgentEvent[] = [];
    const agents = new Map<string, VykorAgent>();
    let assetId = "";
    const client: StreamingMessageClient = {
      async *streamMessage(params) {
        const latestUser = params.messages
          .filter((message) => message.type === "user")
          .at(-1);
        const userText = latestUser?.type === "user" && typeof latestUser.content === "string"
          ? latestUser.content
          : "";
        const usedTools = params.messages
          .filter((message) => message.type === "assistant")
          .flatMap((message) => message.type === "assistant" ? message.toolUses ?? [] : [])
          .map((toolUse) => toolUse.name);

        if (userText === "read the root attachment") {
          if (!usedTools.includes("Read")) {
            yield {
              type: "tool_use_start" as const,
              toolUse: {
                type: "tool_use" as const,
                id: "child-read-attachment",
                name: "Read",
                input: {
                  file_path: `attachment://${assetId}/root-notes.txt`,
                  offset: 1,
                  limit: 10,
                },
              },
            };
            yield { type: "complete" as const, stopReason: "tool_use" };
            return;
          }
          yield {
            type: "text_delta" as const,
            delta: `child read: ${latestToolResultText(params.messages)}`,
          };
          yield { type: "complete" as const, stopReason: "end_turn" };
          return;
        }

        if (userText === "try the other session attachment") {
          if (!usedTools.includes("Read")) {
            yield {
              type: "tool_use_start" as const,
              toolUse: {
                type: "tool_use" as const,
                id: "other-read-attachment",
                name: "Read",
                input: {
                  file_path: `attachment://${assetId}/root-notes.txt`,
                  offset: 1,
                  limit: 10,
                },
              },
            };
            yield { type: "complete" as const, stopReason: "tool_use" };
            return;
          }
          yield {
            type: "text_delta" as const,
            delta: `other session: ${latestToolResultText(params.messages)}`,
          };
          yield { type: "complete" as const, stopReason: "end_turn" };
          return;
        }

        if (!usedTools.includes("Agent")) {
          yield {
            type: "tool_use_start" as const,
            toolUse: {
              type: "tool_use" as const,
              id: "spawn-attachment-child",
              name: "Agent",
              input: {
                description: "Read the root attachment",
                prompt: "read the root attachment",
                cwd: dir,
              },
            },
          };
          yield { type: "complete" as const, stopReason: "tool_use" };
          return;
        }

        if (!usedTools.includes("JobWait")) {
          const spawned = JSON.parse(
            toolResultText(params.messages, "spawn-attachment-child"),
          ) as { jobId?: string; runId?: string };
          if (!spawned.jobId || !spawned.runId) throw new Error("Agent tool did not return a child job and run id");
          yield {
            type: "tool_use_start" as const,
            toolUse: {
              type: "tool_use" as const,
              id: "wait-attachment-child",
              name: "JobWait",
              input: { targets: [{ target: { kind: "agent", jobId: spawned.jobId, runId: spawned.runId } }], timeoutSeconds: 5 },
            },
          };
          yield { type: "complete" as const, stopReason: "tool_use" };
          return;
        }

        yield {
          type: "text_delta" as const,
          delta: `root received: ${latestToolResultText(params.messages)}`,
        };
        yield { type: "complete" as const, stopReason: "end_turn" };
      },
    };
    const application = new DaemonApplication({
      store,
      settings: {
        apiFormat: "anthropic",
        model: "child-attachment-e2e-model",
        maxTurns: 5,
        // 本例验证附件会话隔离，不运行交互审批或额外的模型审批请求。
        permission: { mode: "full_access" },
        sandbox: { enabled: false },
        plugins: { enabled: false },
        memory: { enabled: false },
      },
      createAgent: hostedAgentFactory(async (context) => {
        attachmentReadTool = context.options.toolDecorators?.find((tool) => tool.name === "Read")?.decorate(createFileReadTool({ settings: context.options.settings }));
        if (!attachmentReadTool) throw new Error("attachment Read decorator missing");
        const agent = await createDefaultNodeAgent({
          ...context.options,
          client,
          onEvent: async (event) => {
            events.push(event);
            await context.options.onEvent?.(event);
          },
        });
        agents.set(context.session.id, agent);
        return agent;
      }),
      log: () => {},
    });

    try {
      await application.ready();
      const rootSession = application.commands.createSession({
        cwd: dir,
        model: "child-attachment-e2e-model",
      });
      const attachment = await application.attachments.import({
        displayName: "root-notes.txt",
        declaredMediaType: "text/plain",
        content: new Blob(["attachment visible through the child tool"]).stream(),
      });
      assetId = attachment.id;
      store.conversationTransactions.admitPrompt({
        id: "root-attachment-input",
        sessionId: rootSession.id,
        content: "",
        attachments: [{ assetId: attachment.id, intent: "tool_resource" }],
      });
      const rootAdmission = await application.interactions.admitPrompt(rootSession.id, {
        items: [{ type: "text", text: "delegate the attachment read" }],
      });
      const rootResult = await application.runControl.awaitRun(rootSession.id, rootAdmission.run!.id);
      expect(rootResult.error).toBeUndefined();
      expect(rootResult).toMatchObject({
        status: "completed",
        output: expect.stringContaining("attachment visible through the child tool"),
      });
      const childCreated = events.find((event) => event.type === "child.created");
      if (!childCreated || childCreated.type !== "child.created") {
        throw new Error("real child lifecycle did not emit child.created");
      }
      const childSessionId = childCreated.data.sessionId;
      expect(events).toContainEqual(expect.objectContaining({
        type: "tool.started",
        context: expect.objectContaining({ sessionId: childSessionId }),
        data: expect.objectContaining({
          toolUse: expect.objectContaining({ name: "Read" }),
        }),
      }));

      const child = agents.get(rootSession.id)?.children.getBySessionId(childSessionId);
      expect(child).toBeDefined();
      await child!.close();
      expect(events).toContainEqual(expect.objectContaining({
        type: "child.closed",
        data: expect.objectContaining({ sessionId: childSessionId }),
      }));
      const closedChildRead = await attachmentReadTool!.execute(
        { file_path: `attachment://${attachment.id}/root-notes.txt`, offset: 1, limit: 1 },
        { cwd: dir, sessionId: childSessionId },
      );
      expect(closedChildRead).toMatchObject({ isError: true });
      expect((closedChildRead.content[0] as { text: string }).text)
        .toContain("attachment_resource_access_denied");

      const otherSession = application.commands.createSession({
        cwd: dir,
        model: "child-attachment-e2e-model",
      });
      const otherAdmission = await application.interactions.admitPrompt(otherSession.id, {
        items: [{ type: "text", text: "try the other session attachment" }],
      });
      // Undeclared tools remain non-replayable, but their error is delivered to
      // the model so it can explain the denial without terminating the Run.
      await expect(
        application.runControl.awaitRun(otherSession.id, otherAdmission.run!.id),
      ).resolves.toMatchObject({
        status: "completed",
        output: expect.stringContaining("attachment_resource_access_denied"),
      });
      const deniedPart = store.conversations.listMessageParts(otherSession.id)
        .find((part) => part.toolUseId === "other-read-attachment");
      expect(deniedPart).toMatchObject({
        type: "tool",
        status: "failed",
        isError: true,
        output: {
          isError: true,
          executionState: "unknown",
          content: expect.arrayContaining([
            expect.objectContaining({
              type: "text",
              text: expect.stringContaining("attachment_resource_access_denied"),
            }),
          ]),
        },
      });
    } finally {
      await application.close().catch(() => {});
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("把附件目录和成功 Run 写入的 session checkpoint 一起提供给 compact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-session-memory-"));
    const previousConfigDir = process.env.VYKOR_CONFIG_DIR;
    process.env.VYKOR_CONFIG_DIR = join(dir, "config");
    const store = new SessionStore({ path: join(dir, "store.db") });
    let compactContextProvider: CompactContextProvider | undefined;
    let failSettingsRead = false;
    const settings = {
      model: "test-model",
      apiFormat: "openai" as const,
      maxTurns: 10,
      permission: { mode: "default" as const },
      plugins: { enabled: false },
      memory: {
        enabled: true,
        sessionMemoryEnabled: true,
        autoExtractEnabled: false,
      },
    };
    const application = new DaemonApplication({
      store,
      settings,
      getSettingsForCwd: async () => {
        if (failSettingsRead) throw new Error("invalid project settings");
        return settings;
      },
      createAgent: hostedAgentFactory(async (context) => ({
        ...(await createEchoAgent(context)),
        setCompactContextProvider: (provider) => {
          compactContextProvider = provider;
        },
      })),
      log: () => {},
    });

    try {
      await application.ready();
      const session = application.commands.createSession({
        cwd: dir,
        model: "test-model",
      });
      const admission = await application.interactions.admitPrompt(session.id, {
        items: [{ type: "text", text: "preserve this checkpoint detail" }],
      });
      await expect(
        application.runControl.awaitRun(session.id, admission.run!.id),
      ).resolves.toMatchObject({ status: "completed" });
      const attachment = await application.attachments.import({
        displayName: "phase-two-notes.txt",
        declaredMediaType: "text/plain",
        content: new Blob(["attachment checkpoint detail"]).stream(),
      });
      store.conversationTransactions.admitPrompt({
        id: "attachment-catalog-input",
        sessionId: session.id,
        content: "",
        attachments: [{ assetId: attachment.id, intent: "tool_resource" }],
      });

      expect(compactContextProvider).toBeDefined();
      const compactContext = await compactContextProvider!();
      expect(compactContext).toMatchObject({
        sessionMemory: expect.stringContaining("preserve this checkpoint detail"),
        supplementalSections: [{
          heading: "Conversation Attachments",
          content: expect.stringContaining(`assetId=${attachment.id}`),
        }],
      });
      expect(compactContext.supplementalSections?.[0]?.content)
        .toContain("Use Read with attachment://");

      failSettingsRead = true;
      const withoutCheckpoint = await compactContextProvider!();
      expect(withoutCheckpoint.sessionMemory).toBeUndefined();
      expect(withoutCheckpoint.supplementalSections).toEqual(compactContext.supplementalSections);
    } finally {
      await application.close().catch(() => {});
      store.close();
      if (previousConfigDir === undefined) delete process.env.VYKOR_CONFIG_DIR;
      else process.env.VYKOR_CONFIG_DIR = previousConfigDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("validates the session checkpoint against durable history after rewind (worktree=%s)", async worktree => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-rewind-checkpoint-"));
    const database = join(dir, "store.db");
    const settingsRoot = worktree ? join(dir, "project") : dir;
    mkdirSync(settingsRoot, { recursive: true });
    vi.stubEnv("VYKOR_CONFIG_DIR", join(dir, "config"));
    let store = new SessionStore({ path: database });
    let application: DaemonApplication | undefined;
    let compactContext: CompactContextProvider | undefined;
    const settings = {
      model: "test-model", apiFormat: "openai" as const, maxTurns: 8,
      permission: { mode: "default" as const }, sandbox: { enabled: false },
      plugins: { enabled: false },
      memory: { enabled: false, sessionMemoryEnabled: true, autoExtractEnabled: false },
    };
    const client: StreamingMessageClient = { async *streamMessage() {
      yield { type: "text_delta", delta: "Checkpoint reply." };
      yield { type: "complete", stopReason: "end_turn" };
    } };
    const open = async () => {
      const app = new DaemonApplication({
        store, settings, log: () => {},
        createAgent: async context => {
          const agent = await createDefaultNodeAgent({ ...context.options, client });
          const setCompactContext = agent.setCompactContextProvider.bind(agent);
          agent.setCompactContextProvider = provider => {
            compactContext = provider;
            setCompactContext(provider);
          };
          return { agent, host: agent.host };
        },
      });
      await app.ready();
      return app;
    };

    try {
      const app = application = await open();
      const session = app.commands.createSession({
        cwd: dir, model: settings.model, metadata: { desktop: { settingsRoot } },
      });
      const text = "This fact was in a turn that will be rewound.";
      const admitted = await app.interactions.admitPrompt(session.id, { content: text });
      expect(await app.runControl.awaitRun(session.id, admitted.run!.id)).toMatchObject({ status: "completed" });
      await vi.waitFor(() => {
        expect(getSessionMemoryContent(getSessionMemoryPath(settingsRoot, session.id))).toContain(text);
      });
      expect((await compactContext!()).sessionMemory ?? "").toContain(text);
      settings.memory.sessionMemoryEnabled = false;
      expect((await compactContext!()).sessionMemory).toBeUndefined();
      settings.memory.sessionMemoryEnabled = true;
      await vi.waitFor(() => expect(app.runControl.hasWork(session.id)).toBe(false));
      await app.maintenance.rewind(session.id, 1);
      expect((await compactContext!()).sessionMemory ?? "").not.toContain(text);
      await app.close();
      application = undefined;
      store.close();

      store = new SessionStore({ path: database });
      compactContext = undefined;
      application = await open();
      await application.control.inspectRuntimeHooks(session.id);
      expect((await compactContext!()).sessionMemory ?? "").not.toContain(text);
      expect(store.conversations.listMessages(session.id)).toHaveLength(0);
    } finally {
      await application?.close();
      store.close();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("让模型工具创建的后台 shell 立即进入统一 Jobs，并可被取消", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-background-shell-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    let agent: VykorAgent | undefined;
    const callId = "create-background-shell";
    const client: StreamingMessageClient = {
      async *streamMessage({ messages }) {
        if (!messages.some(message => message.type === "tool_result" && message.toolUseId === callId)) {
          yield { type: "tool_use_start", toolUse: {
            type: "tool_use", id: callId, name: "BackgroundShellCreate",
            input: {
              command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('background-ready\\n'); setInterval(() => {}, 1000)"`,
              description: "background shell integration test",
            },
          } };
          yield { type: "complete", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Background shell dispatched." };
        yield { type: "complete", stopReason: "end_turn" };
      },
    };
    const application = new DaemonApplication({
      store,
      settings: {
        model: "test-model", apiFormat: "openai", maxTurns: 4,
        permission: { mode: "full_access" }, sandbox: { enabled: false },
        plugins: { enabled: false }, memory: { enabled: false },
      },
      createAgent: async context => {
        const node = await createDefaultNodeAgent({ ...context.options, client });
        agent = node;
        return { agent: node, host: node.host };
      },
      log: () => {},
    });

    try {
      await application.ready();
      const session = application.commands.createSession({ cwd: dir, model: "test-model" });
      const admission = await application.interactions.admitPrompt(session.id, {
        items: [{ type: "text", text: "start a background command" }],
      });
      await expect(application.runControl.awaitRun(session.id, admission.run!.id))
        .resolves.toMatchObject({ status: "completed", output: "Background shell dispatched." });
      expect(store.conversations.listMessageParts(session.id).find(part => part.toolUseId === callId))
        .toMatchObject({ toolName: "BackgroundShellCreate", status: "completed", output: { executionState: "completed" } });
      const created = JSON.parse(toolResultText(agent!.getHistory(), callId)) as { jobId: string };
      expect(created).toMatchObject({ jobId: expect.any(String), target: { kind: "shell", jobId: created.jobId } });
      const target = { kind: "shell", jobId: created.jobId } as const;

      await expect(application.jobs.list({ sessionId: session.id, kinds: ["shell"] }))
        .resolves.toMatchObject({ jobs: [{ id: created.jobId, kind: "shell", ownerSession: session.id }], errors: [] });
      await expect(application.jobs.list({ sessionId: session.id, kinds: ["terminal"] }))
        .resolves.toEqual({ jobs: [], errors: [] });
      await vi.waitFor(async () => {
        const read = await application.jobs.read({ sessionId: session.id, target });
        expect(read.text).toContain("background-ready");
        expect(read.snapshot).toMatchObject({ target, kind: "shell", status: "running", ownerSession: session.id, cwd: dir });
      }, { timeout: 5_000 });
      expect(store.runs.listSessionTasks(session.id)).toMatchObject([
        { id: created.jobId, type: "shell", status: "running" },
      ]);

      const cancelled = await application.jobs.cancel({ sessionId: session.id, target, reason: "test complete" });
      expect(["stopping", "killed"]).toContain(cancelled.status);
      await expect(application.jobs.wait({ sessionId: session.id, target, timeoutMs: 5_000 }))
        .resolves.toMatchObject({ timedOut: false, snapshot: { id: created.jobId, kind: "shell", status: "killed" } });
      expect(store.runs.getSessionTask(created.jobId)).toMatchObject({ status: "stopped", output: expect.stringContaining("background-ready") });
    } finally {
      try { await application.close(); }
      finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it("uses attachment transactions for daemon imports and cached OCR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-attachment-boundary-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    const recognize = vi.spyOn(LightOcrEngine.prototype, "recognize").mockResolvedValue({
      lines: [{
        text: "invoice 123",
        confidence: 1,
        box: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
      }],
      timing: { totalMs: 1 },
      modelProfile: "small",
    });
    let imageToText: ToolDefinition | undefined;
    const application = new DaemonApplication({
      store,
      createAgent: hostedAgentFactory(async (context) => {
        imageToText = context.options.tools?.find((tool) => tool.name === "ImageToText");
        return await createEchoAgent(context);
      }),
      log: () => {},
    });
    try {
      await application.ready();
      const session = application.commands.createSession({ cwd: dir, model: "test-model" });
      const admission = await application.interactions.admitPrompt(session.id, {
        items: [{ type: "text", text: "hello" }],
      });
      await application.runControl.awaitRun(session.id, admission.run!.id);
      expect(imageToText).toBeDefined();
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      );
      const asset = await application.attachments.import({
        displayName: "invoice.png",
        declaredMediaType: "image/png",
        content: new Blob([png]).stream(),
      });
      store.conversationTransactions.admitPrompt({ sessionId: session.id, content: "", attachments: [{ assetId: asset.id }] });
      const first = await imageToText!.execute({ attachment_id: asset.id }, { cwd: dir, sessionId: session.id });
      const cached = await imageToText!.execute({ attachment_id: asset.id }, { cwd: dir, sessionId: session.id });
      expect(first.isError).not.toBe(true);
      expect(cached.isError).not.toBe(true);
      expect(cached.content).toEqual(first.content);
      expect(cached.metadata).toMatchObject({ attachmentOcr: { cached: true } });
      expect(recognize).toHaveBeenCalledOnce();
      expect(store.attachments.listAttachmentRepresentations(asset.id)).toMatchObject([
        { status: "completed", text: "invoice 123" },
      ]);
    } finally {
      await application.close();
      store.close();
      recognize.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("缺省 settings 的宿主仍可完成普通会话，并拒绝显式插件引用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-application-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    const application = new DaemonApplication({
      store,
      createAgent: hostedAgentFactory(createEchoAgent),
      log: () => {},
    });
    try {
      expect(() =>
        application.commands.createSession({
          cwd: process.cwd(),
          model: "too-early",
        }),
      ).toThrow("Durable Agent Application is not ready");
      await application.ready();
      const session = application.commands.createSession({
        cwd: process.cwd(),
        model: "test-model",
      });
      const admission = await application.interactions.admitPrompt(session.id, {
        items: [{ type: "text", text: "hello" }],
      });

      expect(admission.run).toBeDefined();
      await expect(
        application.runControl.awaitRun(session.id, admission.run!.id),
      ).resolves.toEqual({ status: "completed", output: "echo: hello" });
      expect(store.conversations.getInput(admission.input.id)?.metadata).toMatchObject({
        pluginScope: { scopeVersion: 2, pluginIds: [], candidates: [] },
      });
      expect(store.runs.getRun(admission.run!.id)?.metadata.pluginSelection).toMatchObject({
        status: "resolved", pluginId: null, pluginIds: [], candidates: [],
      });
      expect(application.queries.getSessionState(session.id)).toMatchObject({
        session: { id: session.id },
        runs: [{ id: admission.run!.id, status: "completed" }],
      });
      expect(
        application.events.list({ sessionId: session.id }).length,
      ).toBeGreaterThan(0);

      await expect(application.interactions.admitPrompt(session.id, {
        id: "unavailable-plugin-input",
        items: [{ type: "capability", kind: "plugin", pluginId: "unavailable.plugin", displayName: "Unavailable" }],
      })).rejects.toMatchObject({ status: 409, message: "session_plugin_capability_unavailable" });
      expect(store.conversations.getInput("unavailable-plugin-input")).toBeUndefined();
      expect(application.queries.getSessionState(session.id)?.runs).toHaveLength(1);

      await application.close();
      await application.close();
    } finally {
      await application.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("让不同外部聊天使用不同 Session，并对重复平台消息复用同一个 Run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-channel-application-"));
    const path = join(dir, "store.db");
    let store = new SessionStore({ path });
    let application = new DaemonApplication({
      store,
      createAgent: hostedAgentFactory(createEchoAgent),
      log: () => {},
    });
    const message = {
      connector: "feishu",
      accountId: "app-1",
      externalMessageId: "message-1",
      senderId: "user-1",
      content: "hello from bot",
      cwd: process.cwd(),
      model: "test-model",
    };
    try {
      await application.ready();
      const [first, duplicate] = await Promise.all([
        application.channels.handleMessage({
          ...message,
          chatId: "chat-1",
        }),
        application.channels.handleMessage({
          ...message,
          chatId: "chat-1",
        }),
      ]);
      const otherChat = await application.channels.handleMessage({
        ...message,
        externalMessageId: "message-2",
        chatId: "chat-2",
      });

      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.delivery.runId).toBe(first.delivery.runId);
      expect(duplicate.delivery.id).toBe(first.delivery.id);
      expect(otherChat.conversation.sessionId).not.toBe(
        first.conversation.sessionId,
      );
      await expect(
        application.channels.handleMessage({
          ...message,
          chatId: "chat-1",
          content: "changed body with the same platform id",
        }),
      ).rejects.toThrow("Prompt id is already used");

      await application.commands.archiveSessionTree(
        first.conversation.sessionId,
      );
      const afterArchive = await application.channels.handleMessage({
        ...message,
        chatId: "chat-1",
        externalMessageId: "message-3",
      });
      expect(afterArchive.conversation.sessionId).not.toBe(
        first.conversation.sessionId,
      );

      await application.close();
      store.close();
      store = new SessionStore({ path });
      application = new DaemonApplication({
        store,
        createAgent: hostedAgentFactory(createEchoAgent),
        log: () => {},
      });
      await application.ready();
      expect(
        application.channels.status({ connector: "feishu" }).conversations,
      ).toContainEqual(
        expect.objectContaining({
          chatId: "chat-1",
          sessionId: afterArchive.conversation.sessionId,
        }),
      );
    } finally {
      await application.close().catch(() => {});
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("重投递带附件的渠道消息时不重复导入、不触发 prompt_id_conflict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vykor-channel-attachment-redelivery-"));
    const store = new SessionStore({ path: join(dir, "store.db") });
    const application = new DaemonApplication({
      store,
      createAgent: hostedAgentFactory(createEchoAgent),
      log: () => {},
    });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    let downloadCount = 0;
    let importCount = 0;
    const channels = new ChannelApplicationService({
      sessionQueries: {
        getInput: (inputId) => application.store.conversations.getInput(inputId),
        getSession: (sessionId) => application.store.sessions.get(sessionId),
      },
      channels: application.store.channels,
      sessionCommands: application.commands,
      sessionInteractions: application.interactions,
      runControl: application.runControl,
      log: () => {},
      attachments: {
        import: async (input) => {
          importCount += 1;
          return application.attachments.import(input);
        },
      },
      downloadChannelAttachment: async () => {
        downloadCount += 1;
        return {
          stream: new Blob([bytes]).stream(),
          mimeType: "image/png",
        };
      },
    });
    const message = {
      connector: "feishu",
      accountId: "app-1",
      chatId: "chat-attachment",
      externalMessageId: "msg-attachment-1",
      senderId: "user-1",
      content: "",
      cwd: process.cwd(),
      model: "test-model",
      metadata: { attachments: [{ type: "image", externalId: "img_v2_9" }] },
    };
    try {
      await application.ready();
      const first = await channels.handleMessage({ ...message });
      const second = await channels.handleMessage({ ...message });

      expect(second.duplicate).toBe(true);
      expect(second.delivery.runId).toBe(first.delivery.runId);
      // 只下载/导入一次；重投递复用首次的附件引用。
      expect(downloadCount).toBe(1);
      expect(importCount).toBe(1);
    } finally {
      await application.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function latestToolResultText(
  messages: Parameters<StreamingMessageClient["streamMessage"]>[0]["messages"],
): string {
  const latest = messages.filter((message) => message.type === "tool_result").at(-1);
  if (!latest || latest.type !== "tool_result") return "";
  return latest.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function toolResultText(
  messages: Parameters<StreamingMessageClient["streamMessage"]>[0]["messages"],
  toolUseId: string,
): string {
  const result = messages.find((message) =>
    message.type === "tool_result" && message.toolUseId === toolUseId
  );
  if (!result || result.type !== "tool_result") return "";
  // The fake model parses the payload; archive guidance is a separate text block.
  return result.content
    .flatMap((block) => block.type === "text"
      && !(result.resultRef && block.text.startsWith(`[tool-output-ref: ${result.resultRef.id}]`))
      ? [block.text] : [])
    .join("");
}
