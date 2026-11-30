import { platform, machine } from "node:os";
import { normalizeTokenMetering } from "./streaming/token-metering.js";
import type { UsageSnapshot } from "@vykor/agent-contracts";
import type { ContentBlock, Message, ToolUseBlock } from "@vykor/agent-contracts";
import type { StreamEvent, StreamingMessageClient, StreamMessageParams, ToolDefinition } from "@vykor/agent-contracts";
import { assertNativeImageMediaType, type ProviderConfig } from "./registry";
import {
  AuthenticationFailure,
  protocolFailure,
  streamIncompleteFailure,
  toModelRequestFailure,
} from "../errors/index";
import { createRequestLifecycle } from "./requests/retry";
import { parseToolInput } from "./tools/tool-input.js";
import { createToolPathSummary, isFileTool } from "./tools/tool-path-summary.js";
import { ModelRequestFailure } from "@vykor/agent-contracts";
import {
  prepareNativeImagePayload,
  preparedImageDataUrl,
  prepareUserContentWithVisionImages,
  replaceMissingToolResultImages,
  withoutRevokedMemoryImages,
} from "./media/native-image-payload.js";
import { decodeGeneratedPng } from "./media/generated-png.js";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";

export function resolveCodexUrl(baseURL?: string): string {
  let trimmed = (baseURL ?? "").trim();
  if (trimmed && !trimmed.includes("chatgpt.com/backend-api")) {
    trimmed = "";
  }
  const raw = (trimmed || DEFAULT_CODEX_BASE_URL).replace(/\/+$/, "");
  if (raw.endsWith("/codex/responses")) return raw;
  if (raw.endsWith("/codex")) return `${raw}/responses`;
  return `${raw}/codex/responses`;
}

export function buildCodexHeaders(token: string, sessionId?: string): Record<string, string> {
  const accountId = extractAccountId(token);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "chatgpt-account-id": accountId,
    originator: "vykor",
    "User-Agent": `vykor (${platform().toLowerCase()} ${machine() || "unknown"})`,
    "OpenAI-Beta": "responses=experimental",
    accept: "text/event-stream",
    "content-type": "application/json",
  };
  if (sessionId) headers.session_id = sessionId;
  return headers;
}

export class CodexSubscriptionClient implements StreamingMessageClient {
  readonly supportsNativeImageGeneration = true;
  private readonly url: string;

  constructor(private config: ProviderConfig) {
    this.url = resolveCodexUrl(config.baseURL);
  }

  prepareUserContent(
    content: string | ContentBlock[],
    options?: { signal?: AbortSignal },
  ): Promise<string | ContentBlock[]> {
    return prepareUserContentWithVisionImages(content, options);
  }

  async *streamMessage(params: StreamMessageParams): AsyncIterable<StreamEvent> {
    yield* this.streamOnce(params);
  }

  private async *streamOnce(params: StreamMessageParams): AsyncIterable<StreamEvent> {
    const input = await convertMessagesToCodex(params.messages, params.abortSignal);
    const tools = params.tools?.map(convertToolToCodex) ?? [];
    if (params.allowImageGeneration === true) tools.push({ type: "image_generation" });
    const body: Record<string, unknown> = {
      model: params.model,
      store: false,
      stream: true,
      instructions: params.system || "You are Vykor.",
      input,
      text: { verbosity: "medium" },
      include: ["reasoning.encrypted_content"],
      tool_choice: "auto",
      parallel_tool_calls: true,
    };
    if (tools.length) body.tools = tools;

    const lifecycle = createRequestLifecycle({
      external: params.abortSignal,
      requestTimeoutMs: params.requestTimeoutMs,
      streamIdleTimeoutMs: params.streamIdleTimeoutMs,
    });

    try {
      let response: Response;
      try {
        const current = withoutRevokedMemoryImages(params);
        if (current !== params) body.input = await convertMessagesToCodex(current.messages, lifecycle.signal);
        response = await fetch(this.url, {
          method: "POST",
          headers: buildCodexHeaders(this.config.apiKey),
          body: JSON.stringify(body),
          signal: lifecycle.signal,
        });
      } catch (error) {
        throw this.failModelRequest(error, "request", lifecycle, params.abortSignal);
      }

      if (!response.ok) {
        const payload = await response.text();
        let code: string | undefined;
        try {
          const parsed = JSON.parse(payload) as unknown;
          if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.code === "string") {
            code = parsed.error.code;
          }
        } catch { /* Non-JSON error body has no structured code. */ }
        throw toModelRequestFailure(
          Object.assign(new Error(formatStatusError(response.status, payload)), {
            status: response.status,
            headers: response.headers,
            ...(code ? { code } : {}),
          }),
          "request",
        );
      }
      if (!response.body) {
        throw new ModelRequestFailure(
          "Codex response did not include a stream body.",
          { kind: "protocol", phase: "request", retryable: false },
        );
      }

      const toolCalls: ToolUseBlock[] = [];
      const outputPhases = new Map<string, "commentary" | "final_answer">();
      const toolProgress = new Map<string, { toolUseId?: string; toolName?: string; receivedChars: number; filePath?: string | null }>();
      const pathSummaries = new Map<string, ReturnType<typeof createToolPathSummary>>();
      const generatedImages = new Map<string, Buffer | undefined>();
      let stopReason = "end_turn";
      let completed = false;
      let imageTerminalSeen = false;
      let incompleteReason: string | undefined;

      lifecycle.markStreamStarted();
      try {
        for await (const event of iterSseEvents(response.body, lifecycle.signal, async () => {
          lifecycle.touch();
          await params.onStreamActivity?.();
        })) {
          lifecycle.signal.throwIfAborted();
          const eventType = event.type;
          const responsePayload = event.response;
          if (params.allowImageGeneration === true) {
            for (const image of hostedImageItems(event)) {
              if (!generatedImages.has(image.id)) {
                generatedImages.set(image.id, undefined);
                yield { type: "image_generation_started", imageId: image.id };
              }
              if (image.result !== undefined && !generatedImages.get(image.id)) {
                const bytes = decodeGeneratedPng(image.result);
                if (bytes) generatedImages.set(image.id, bytes);
              }
            }
          }
          if (isRecord(responsePayload)) {
            const usage = usageFromResponse(responsePayload,
              eventType === "response.completed" || eventType === "response.incomplete" || eventType === "response.failed");
            if (usage) yield { type: "usage", usage };
          }
          if (eventType === "response.output_item.added") {
            const item = event.item;
            if (isRecord(item) && typeof item.id === "string") {
              const phase = assistantPhase(item.phase);
              if (phase) outputPhases.set(item.id, phase);
              if (item.type === "function_call") {
                const progress = {
                  ...(typeof item.call_id === "string" ? { toolUseId: item.call_id } : {}),
                  ...(typeof item.name === "string" ? { toolName: item.name } : {}),
                  receivedChars: typeof item.arguments === "string" ? item.arguments.length : 0,
                };
                toolProgress.set(item.id, progress);
                const summary = createToolPathSummary();
                pathSummaries.set(item.id, summary);
                const filePath = summary.push(typeof item.arguments === "string" ? item.arguments : "");
                yield { type: "tool_generation_progress", toolKey: item.id, ...progress,
                  ...(isFileTool(progress.toolName) && filePath !== undefined ? { filePath } : {}),
                };
              }
            }
          } else if (eventType === "response.function_call_arguments.delta") {
            if (typeof event.item_id === "string" && typeof event.delta === "string") {
              const progress = toolProgress.get(event.item_id) ?? { receivedChars: 0 };
              progress.receivedChars += event.delta.length;
              toolProgress.set(event.item_id, progress);
              let summary = pathSummaries.get(event.item_id);
              if (!summary) { summary = createToolPathSummary(); pathSummaries.set(event.item_id, summary); }
              const filePath = summary.push(event.delta);
              if (isFileTool(progress.toolName) && filePath !== undefined) progress.filePath = filePath;
              else delete progress.filePath;
              yield { type: "tool_generation_progress", toolKey: event.item_id, ...progress };
            }
          } else if (eventType === "response.output_text.delta") {
            const delta = event.delta;
            if (typeof delta === "string" && delta) {
              const itemId = typeof event.item_id === "string" ? event.item_id : "";
              const phase = outputPhases.get(itemId);
              yield { type: "text_delta", delta, ...(phase ? { phase } : {}) };
            }
          } else if (eventType === "response.output_item.done") {
            const item = event.item;
            if (!isRecord(item)) continue;
            if (typeof item.id === "string") {
              const phase = assistantPhase(item.phase);
              if (phase) outputPhases.set(item.id, phase);
            }
            if (item.type !== "function_call") continue;
            const callId = typeof item.call_id === "string" ? item.call_id : "";
            const name = typeof item.name === "string" ? item.name : "";
            if (!callId || !name) continue;
            if (typeof item.id === "string") {
              const previous = toolProgress.get(item.id);
              const receivedChars = typeof item.arguments === "string" ? item.arguments.length : previous?.receivedChars ?? 0;
              if (!previous || previous.receivedChars !== receivedChars || previous.toolUseId !== callId || previous.toolName !== name) {
                const filePath = typeof item.arguments === "string" ? createToolPathSummary().push(item.arguments) : previous?.filePath;
                yield { type: "tool_generation_progress", toolKey: item.id, toolUseId: callId, toolName: name, receivedChars,
                  ...(isFileTool(name) && filePath !== undefined ? { filePath } : {}),
                };
              }
            }
            toolCalls.push({
              type: "tool_use",
              id: callId,
              name,
              ...parseToolInput(item.arguments),
            });
          } else if (eventType === "response.completed") {
            if (!generatedImages.size || isRecord(responsePayload)) {
              completed = true;
              stopReason = toolCalls.length > 0 ? "tool_use" : "stop";
              if (generatedImages.size) {
                imageTerminalSeen = true;
                incompleteReason = undefined;
                break;
              }
            }
          } else if (eventType === "response.incomplete") {
            incompleteReason = readIncompleteReason(event);
            if (incompleteReason !== undefined && generatedImages.size) {
              completed = false;
              imageTerminalSeen = true;
              break;
            }
          } else if (eventType === "response.failed") {
            throw this.streamFailure(event, "Codex response failed", response.headers);
          } else if (eventType === "error") {
            throw this.streamFailure(event, "Codex error", response.headers);
          }
        }
        if (generatedImages.size && !imageTerminalSeen) {
          throw streamIncompleteFailure("Codex 生图流在收到可核实的响应终态前结束");
        }
        if (!completed) {
          if (incompleteReason !== undefined && isLengthLimitedIncomplete(incompleteReason)) {
            stopReason = toolCalls.length > 0 ? "tool_use" : "max_tokens";
          } else if (incompleteReason !== undefined) {
            throw protocolFailure(`Codex 响应未完成：${incompleteReason}`);
          } else {
            throw streamIncompleteFailure("Codex 流在收到 response.completed 前结束");
          }
        }
        lifecycle.signal.throwIfAborted();
      } catch (error) {
        const failure = this.failModelRequest(error, "stream", lifecycle, params.abortSignal);
        if (!params.abortSignal?.aborted && generatedImages.size && failure instanceof ModelRequestFailure) {
          // The image may already have been generated and charged upstream.
          throw new ModelRequestFailure("Codex 生图开始后未收到可交付的响应", {
            kind: failure.info.kind, phase: "stream", retryable: false,
          });
        }
        throw failure;
      }

      for (const [imageId, data] of generatedImages) {
        lifecycle.signal.throwIfAborted();
        if (data) yield { type: "image_generation_completed", imageId, data };
      }
      for (const toolUse of toolCalls) {
        if (toolUse.inputError) toolUse.inputError.stopReason = incompleteReason ?? stopReason;
        yield {
          type: "tool_use_start",
          toolUse,
        };
      }

      yield { type: "complete", stopReason };
    } finally {
      lifecycle.dispose();
    }
  }

  private failModelRequest(
    error: unknown,
    phase: "request" | "stream",
    lifecycle: ReturnType<typeof createRequestLifecycle>,
    external?: AbortSignal,
  ): Error {
    if (external?.aborted) {
      return external.reason instanceof Error ? external.reason : new Error(String(external.reason));
    }
    const timeout = lifecycle.timeoutFailure();
    if (timeout) return timeout;
    return toModelRequestFailure(error, phase);
  }

  private streamFailure(event: Record<string, unknown>, fallback: string, headers: Headers): ModelRequestFailure {
    const response = isRecord(event.response) ? event.response : undefined;
    const error = isRecord(event.error) ? event.error
      : response && isRecord(response.error) ? response.error : event;
    return toModelRequestFailure({
      message: formatCodexStreamError(error, fallback),
      error,
      headers,
      request_id: event.request_id ?? error.request_id ?? response?.request_id,
    }, "stream");
  }
}

function hostedImageItems(event: Record<string, unknown>): Array<{ id: string; result?: unknown }> {
  const { type } = event;
  if (type === "response.image_generation_call.in_progress"
    || type === "response.image_generation_call.generating"
    || type === "response.image_generation_call.completed"
    || type === "response.image_generation_call.partial_image") {
    return typeof event.item_id === "string" && event.item_id ? [{ id: event.item_id }] : [];
  }
  const terminal = type === "response.completed" || type === "response.incomplete";
  const items = type === "response.output_item.added" || type === "response.output_item.done"
    ? [event.item]
    : terminal && isRecord(event.response) && Array.isArray(event.response.output) ? event.response.output : [];
  return items.flatMap(item => {
    if (!isRecord(item) || item.type !== "image_generation_call" || typeof item.id !== "string" || !item.id) return [];
    const png = (item.media_type === undefined || item.media_type === "image/png")
      && (item.output_format === undefined || item.output_format === "png");
    const result = type === "response.output_item.done" || terminal ? item.result : undefined;
    return [{ id: item.id, result: png ? result : undefined }];
  });
}

function extractAccountId(token: string): string {
  const payload = decodeJwtPayload(token);
  const authClaim = payload?.[JWT_AUTH_CLAIM];
  if (!isRecord(authClaim)) {
    throw new AuthenticationFailure("Codex access token is missing account metadata.");
  }
  const accountId = authClaim.chatgpt_account_id;
  if (typeof accountId !== "string" || !accountId) {
    throw new AuthenticationFailure("Codex access token is missing chatgpt_account_id.");
  }
  return accountId;
}

async function convertMessagesToCodex(
  messages: readonly Message[],
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  const result: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    signal?.throwIfAborted();
    if (msg.type === "user") {
      const userContent = await convertUserContent(msg.content, signal);
      if (userContent.length) {
        result.push({ role: "user", content: userContent });
      }
    } else if (msg.type === "assistant") {
      if (msg.content.trim()) {
        result.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: msg.content, annotations: [] }],
          ...(msg.phase ? { phase: msg.phase } : {}),
        });
      }
      for (const toolUse of msg.toolUses ?? []) {
        result.push({
          type: "function_call",
          id: `fc_${toolUse.id.slice(0, 58)}`,
          call_id: toolUse.id,
          name: toolUse.name,
          arguments: JSON.stringify(toolUse.input),
        });
      }
    } else if (msg.type === "tool_result") {
      result.push({
        type: "function_call_output",
        call_id: msg.toolUseId,
        output: msg.content.some((block) => block.type === "image")
          ? await convertUserContent(await replaceMissingToolResultImages(msg.content), signal)
          : contentBlocksToText(msg.content),
      });
    }
  }
  return result;
}

async function convertUserContent(
  content: string | ContentBlock[],
  signal?: AbortSignal,
): Promise<Array<Record<string, string>>> {
  if (typeof content === "string") {
    return content.trim() ? [{ type: "input_text", text: content }] : [];
  }
  const blocks: Array<Record<string, string>> = [];
  for (const block of content) {
    if (block.type === "text" && block.text.trim()) {
      blocks.push({ type: "input_text", text: block.text });
    } else if (block.type === "image") {
      blocks.push({
        type: "input_image",
        image_url: await imageBlockToDataUrl(block, signal),
      });
    }
  }
  return blocks;
}

async function imageBlockToDataUrl(
  block: Extract<ContentBlock, { type: "image" }>,
  signal?: AbortSignal,
): Promise<string> {
  const prepared = await prepareNativeImagePayload(block, signal);
  assertNativeImageMediaType(prepared.mediaType);
  return preparedImageDataUrl(prepared);
}

function contentBlocksToText(blocks: ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function convertToolToCodex(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    // Preserve optional fields; Responses may otherwise normalize them into strict required fields.
    strict: false,
  };
}

async function* iterSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onRead?: () => void | Promise<void>,
): AsyncIterable<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reachedEnd = false;
  let cancelled = false;
  const cancel = () => {
    if (cancelled || reachedEnd) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        reachedEnd = true;
        break;
      }
      await onRead?.();
      const searchStart = Math.max(0, buffer.length - 3);
      buffer += decoder.decode(value, { stream: true });
      yield* drainSseBuffer(buffer, searchStart, (next) => {
        buffer = next;
      });
    }
    buffer += decoder.decode();
    yield* drainSseBuffer(`${buffer}\n\n`, Math.max(0, buffer.length - 3), (next) => {
      buffer = next;
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function* drainSseBuffer(
  buffer: string,
  searchStart: number,
  setBuffer: (value: string) => void,
): Iterable<Record<string, unknown>> {
  const delimiter = /\r?\n\r?\n/g;
  delimiter.lastIndex = searchStart;
  let cursor = 0;
  for (let next = delimiter.exec(buffer); next; next = delimiter.exec(buffer)) {
    const frame = buffer.slice(cursor, next.index);
    cursor = delimiter.lastIndex;
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n")
      .trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (isRecord(parsed)) yield parsed;
    } catch {
      continue;
    }
  }
  setBuffer(buffer.slice(cursor));
}

function readIncompleteReason(event: Record<string, unknown>): string | undefined {
  const response = isRecord(event.response) ? event.response : undefined;
  const details = isRecord(response?.incomplete_details)
    ? response!.incomplete_details
    : isRecord(event.incomplete_details)
      ? event.incomplete_details
      : undefined;
  return isRecord(details) && typeof details.reason === "string" ? details.reason.trim() || undefined : undefined;
}

function isLengthLimitedIncomplete(reason: string): boolean {
  return reason === "max_output_tokens" || reason === "max_tokens" || reason === "length";
}

function assistantPhase(value: unknown): "commentary" | "final_answer" | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

function usageFromResponse(response: Record<string, unknown>, finalReport: boolean): UsageSnapshot | undefined {
  const usage = response.usage;
  if (!isRecord(usage)) return undefined;
  return {
    inputTokens: numberValue(usage.input_tokens),
    outputTokens: numberValue(usage.output_tokens),
    metering: { ...normalizeTokenMetering({ input: usage.input_tokens, output: usage.output_tokens }, true, finalReport), raw: { ...usage } },
  };
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function formatStatusError(status: number, payload: string): string {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (isRecord(parsed)) {
      const error = parsed.error;
      if (isRecord(error) && typeof error.message === "string" && error.message.trim()) {
        return error.message;
      }
      if (typeof parsed.detail === "string" && parsed.detail.trim()) {
        return parsed.detail;
      }
    }
  } catch {
    // fall through
  }
  return `Codex request failed with status ${status}`;
}

function formatCodexStreamError(event: Record<string, unknown>, fallback: string): string {
  const error = isRecord(event.error) ? event.error : event;
  const message = typeof error.message === "string" ? error.message : "";
  const code = typeof error.code === "string" ? error.code : "";
  const requestId = typeof error.request_id === "string" ? error.request_id : "";
  const parts = [message || code || fallback];
  if (code) parts.push(`(code=${code})`);
  if (requestId) parts.push(`[request_id=${requestId}]`);
  return parts.join(" ");
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = parts[1]!;
    const padded = payload.padEnd(payload.length + ((4 - payload.length % 4) % 4), "=");
    const parsed = JSON.parse(Buffer.from(padded, "base64url").toString("utf-8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
