import type { StreamingMessageClient, AgentExecutionContext, AgentRunScope, MutableToolRegistry } from "@vykor/agent-contracts";
import { createHash } from "node:crypto";

import type { Message, ModelAttemptFinishedEvent, ModelAttemptStarted } from "@vykor/agent-contracts";
import type { IQueryEngine, ModelRetryPolicy } from "@vykor/core";
import { getProjectMemoryDir } from "@vykor/host-config";
import { streamBufferedModelWithRetry } from "@vykor/core";
import {
  buildMemoryExtractionPrompt,
  detectCredentialValue,
  isMemoryWriteToolCall,
  MemoryManager,
  parseMemoryExtractionRecords,
  selectWritableMemoryExtractionRecords,
} from "@vykor/memory";

import { appendUserProfileUpdate } from "@vykor/prompts";
import { createRememberTool } from "./remember-tool.js";
import type { FrameworkAgentRunToolActivity } from "../../kernel/framework-agent-run.js";

export interface AgentRememberResult {
  skipped: boolean;
  reason?: string;
  writtenIds: string[];
  titles: string[];
}

export type AgentMemoryExecution = Pick<AgentExecutionContext, "emit" | "limits" | "modelAttempts" | "scope">;
export interface AgentRememberOptions {
  automatic?: boolean;
  /** Host-verified tool activity for the latest retained Run when the Agent was reloaded. */
  restoredRunToolActivity?: FrameworkAgentRunToolActivity;
  execution?: Pick<AgentMemoryExecution, "limits"> & {
    scope: Pick<AgentRunScope, "sessionId" | "runId"> & Partial<Pick<AgentRunScope, "inputId" | "traceId" | "signal">>;
    emit?: AgentMemoryExecution["emit"];
  };
}

interface MemoryExtractionRequest {
  messages: Message[];
  apiClient: StreamingMessageClient;
  model: string;
  completedRunToolActivity?: FrameworkAgentRunToolActivity;
  automatic?: boolean;
  signal?: AbortSignal;
  execution?: AgentMemoryExecution;
}

export interface AgentMemoryRuntime {
  manager: MemoryManager;
  directory: string;
  retrieve(userInput: string): Promise<string | null>;
  remember(request: MemoryExtractionRequest): Promise<AgentRememberResult>;
}

export function installAgentMemory(
  memory: AgentMemoryRuntime | undefined,
  tools: Pick<MutableToolRegistry, "register">,
  engine: Pick<IQueryEngine, "setMemoryRetriever">,
): void {
  if (memory) {
    tools.register(
      createRememberTool({
        appendUserProfile: appendUserProfileUpdate,
        projectMemory: memory.manager,
      }),
      { kind: "runtime", id: "memory" },
    );
  }
  engine.setMemoryRetriever(memory ? (input) => memory.retrieve(input) : undefined);
}

export async function createAgentMemoryRuntime(
  cwd: string,
  maxFiles: number,
  sessionId: string,
): Promise<AgentMemoryRuntime> {
  const directory = getProjectMemoryDir(cwd);
  const manager = new MemoryManager(1000, directory);
  await manager.getAll();

  return {
    manager,
    directory,
    async retrieve(userInput) {
      await manager.reload();
      const selected = manager.selectRelevantForPrompt(maxFiles, userInput);
      if (selected.ids.length > 0) await manager.markMemoryUsed(selected.ids);
      return selected.text || null;
    },
    async remember(request) {
      return await extractMemories({
        ...request,
        manager,
        memoryDir: directory,
        cwd,
        sessionId,
      });
    },
  };
}

export async function extractMemories(options: MemoryExtractionRequest & {
  manager: MemoryManager;
  memoryDir: string;
  cwd: string;
  sessionId: string;
  onAttemptStarted?: (event: ModelAttemptStarted) => void | Promise<void>;
  onAttemptFinished?: (event: ModelAttemptFinishedEvent) => void | Promise<void>;
  retryPolicy?: Partial<ModelRetryPolicy>;
}): Promise<AgentRememberResult> {
  const signal = options.signal ?? options.execution?.scope.signal;
  signal?.throwIfAborted();
  if (options.messages.length < 2) {
    return { skipped: true, reason: "not enough messages", writtenIds: [], titles: [] };
  }
  if (hasMemoryWrites(
    options.completedRunToolActivity ??
      toolActivityFromMessages(currentRunMessages(options.messages)),
    options.memoryDir,
    options.cwd,
  )) {
    return {
      skipped: true,
      reason: "main conversation already wrote memory",
      writtenIds: [],
      titles: [],
    };
  }

  await options.manager.reload();
  const manifest = (await options.manager.getActive())
    .slice(0, 80)
    .map((entry) => `- ${entry.name ?? entry.id}: ${(entry.description ?? "").slice(0, 80)}`)
    .join("\n");
  const transcript = options.messages.slice(-12).map(summarizeMessage);
  const prompt = buildMemoryExtractionPrompt(manifest, transcript) +
    (options.automatic
      ? "\nFor automatic memory, copy body directly from the cited user evidence. Do not paraphrase or infer."
      : "");

  let finalText = "";
  await options.execution?.limits?.check("maintenance");
  signal?.throwIfAborted();
  for await (const event of streamBufferedModelWithRetry(
    options.apiClient,
    {
      model: options.model,
      abortSignal: signal,
      messages: [{ type: "user", content: prompt }],
      system: [
        "You maintain Vykor durable memory.",
        "Save only stable, future-useful facts that are not derivable from current files, git history, or documentation.",
        "Do not save secrets. If nothing is worth saving, return {\"memories\": []}.",
      ].join("\n"),
      maxTokens: 2048,
      tools: [],
    },
    {
      limits: options.execution?.limits,
      scope: options.execution?.scope,
      modelAttempts: options.execution?.modelAttempts,
      purpose: "memory",
      onAttemptStarted: async (data) => {
        await options.onAttemptStarted?.(data);
        await options.execution?.emit({ type: "model.attempt.started", data });
      },
      onAttemptFinished: async (event) => {
        const { type: _, ...data } = event;
        await options.execution?.emit({ type: "model.attempt.finished", data });
        await options.onAttemptFinished?.(event);
      },
      ...(options.retryPolicy ? { policy: options.retryPolicy } : {}),
    },
  )) {
    if (event.type === "text_delta") finalText += event.delta;
    if (event.type === "complete") break;
  }
  signal?.throwIfAborted();

  const records = selectWritableMemoryExtractionRecords(
    parseMemoryExtractionRecords(finalText),
  );
  const userTexts = options.messages.slice(-12)
    .filter((message) => message.type === "user")
    .map((message) => typeof message.content === "string"
      ? message.content
      : summarizeContent(message.content));
  const writtenIds: string[] = [];
  const titles: string[] = [];
  for (const record of records) {
    const quote = record.evidence?.trim();
    const normalizedQuote = quote ? quote.replace(/\s+/g, " ") : "";
    const sourceText = normalizedQuote && userTexts.find((text) =>
      text.replace(/\s+/g, " ").includes(normalizedQuote));
    if (options.automatic && (
      record.scope !== "project" || !sourceText ||
      !normalizedQuote.includes(record.body.replace(/\s+/g, " ").trim())
    )) continue;
    if ([record.title, record.description, record.body, ...record.tags].some(
      (value) => detectCredentialValue(value),
    )) continue;
    signal?.throwIfAborted();
    const entry = await options.manager.add(record.body, record.tags, {
      source_type: options.automatic ? "user_message" : "manual_remember",
      source_session_id: options.sessionId,
      ...(sourceText ? { source_message_sha256: createHash("sha256").update(sourceText).digest("hex") } : {}),
    }, {
      name: record.title,
      description: record.description,
      type: record.memoryType,
      scope: record.scope,
    });
    writtenIds.push(entry.id);
    titles.push(record.title);
  }

  return writtenIds.length > 0
    ? { skipped: false, writtenIds, titles }
    : { skipped: true, reason: "no durable memories proposed", writtenIds: [], titles: [] };
}

function hasMemoryWrites(
  activity: FrameworkAgentRunToolActivity,
  memoryDir: string,
  cwd: string,
): boolean {
  const memoryWriteIds = new Set<string>();
  for (const toolUse of activity.toolUses) {
    const input = toolUse.input as Record<string, unknown>;
    if (
      toolUse.name === "Remember" || toolUse.name === "EditPersonalMemory" ||
      isMemoryWriteToolCall(toolUse.name, input, memoryDir, cwd)
    ) {
      memoryWriteIds.add(toolUse.id);
    }
  }
  return activity.toolResults.some(
    (result) =>
      result.isError !== true && memoryWriteIds.has(result.toolUseId),
  );
}

function toolActivityFromMessages(
  messages: Message[],
): FrameworkAgentRunToolActivity {
  const activity: FrameworkAgentRunToolActivity = {
    toolUses: [],
    toolResults: [],
  };
  for (const message of messages) {
    if (message.type === "assistant") {
      for (const toolUse of message.toolUses ?? []) {
        activity.toolUses.push({
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
        });
      }
    } else if (message.type === "tool_result") {
      activity.toolResults.push({
        toolUseId: message.toolUseId,
        isError: message.isError,
      });
    }
  }
  return activity;
}

function currentRunMessages(messages: Message[]): Message[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.type === "user") return messages.slice(index);
  }
  return messages;
}

function summarizeMessage(message: Message): string {
  if (message.type === "tool_result") return `tool: ${summarizeContent(message.content)}`;
  const role = message.type;
  const text = typeof message.content === "string" ? message.content : summarizeContent(message.content);
  const tools = message.type === "assistant" && message.toolUses?.length
    ? ` tools=${message.toolUses.map((tool) => tool.name).join(",")}`
    : "";
  return `${role}: ${text.split(/\s+/).filter(Boolean).join(" ").slice(0, 1200)}${tools}`;
}

function summarizeContent(content: Array<{ type: string; text?: string }>): string {
  return content.map((block) => block.type === "text" ? block.text ?? "" : `[${block.type}]`).join(" ");
}
