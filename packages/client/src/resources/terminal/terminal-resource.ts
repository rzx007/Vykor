import {
  decodeTerminalEvent, decodeTerminalReadResult, decodeTerminalSessionInfo,
  type TerminalCreateRequest, type TerminalEvent, type TerminalReadRequest, type TerminalReadResult,
  type TerminalResizeRequest, type TerminalSessionInfo, type TerminalSignalRequest, type TerminalSource,
  type TerminalWriteRequest,
} from "@vykor/protocol";
import { responseArray, responseField, type HttpTransport } from "../../transport/http-transport.js";
import type { SseTransport } from "../../transport/sse-transport.js";

type RequestOptions = { signal?: AbortSignal };

export class TerminalResource {
  constructor(private readonly transport: HttpTransport, private readonly sse: SseTransport) {}

  async create(input: TerminalCreateRequest, options: RequestOptions = {}): Promise<TerminalSessionInfo> {
    const response = await this.transport.request<unknown>("/terminals", {
      method: "POST", body: input, signal: options.signal,
    });
    return decodeTerminalSessionInfo(responseField(response, "terminal"));
  }

  async list(
    query: { projectId?: string; sessionId?: string; source?: TerminalSource } = {},
    options: RequestOptions = {},
  ): Promise<TerminalSessionInfo[]> {
    const response = await this.transport.request<unknown>("/terminals", { query, signal: options.signal });
    return responseArray(response, "terminals", decodeTerminalSessionInfo);
  }

  async get({ terminalId }: { terminalId: string }, options: RequestOptions = {}): Promise<TerminalSessionInfo> {
    const response = await this.transport.request<unknown>(terminalPath(terminalId), options);
    return decodeTerminalSessionInfo(responseField(response, "terminal"));
  }

  async read({ terminalId, after, maxChars }: TerminalReadRequest, options: RequestOptions = {}): Promise<TerminalReadResult> {
    const response = await this.transport.request<unknown>(`${terminalPath(terminalId)}/output`, {
      query: { after, maxChars }, signal: options.signal,
    });
    return decodeTerminalReadResult(responseField(response, "snapshot"));
  }

  async write({ terminalId, data }: TerminalWriteRequest, options: RequestOptions = {}): Promise<void> {
    const response = await this.transport.request<unknown>(`${terminalPath(terminalId)}/input`, {
      method: "POST", body: { data }, signal: options.signal,
    });
    expectAcknowledgement(response, "written");
  }

  async resize({ terminalId, cols, rows }: TerminalResizeRequest, options: RequestOptions = {}): Promise<void> {
    const response = await this.transport.request<unknown>(`${terminalPath(terminalId)}/resize`, {
      method: "POST", body: { cols, rows }, signal: options.signal,
    });
    expectAcknowledgement(response, "resized");
  }

  async signal({ terminalId, signal }: TerminalSignalRequest, options: RequestOptions = {}): Promise<void> {
    const response = await this.transport.request<unknown>(`${terminalPath(terminalId)}/signal`, {
      method: "POST", body: { signal }, signal: options.signal,
    });
    expectAcknowledgement(response, "signaled");
  }

  async close({ terminalId }: { terminalId: string }, options: RequestOptions = {}): Promise<void> {
    const response = await this.transport.request<unknown>(terminalPath(terminalId), {
      method: "DELETE", signal: options.signal,
    });
    expectAcknowledgement(response, "removed");
  }

  subscribeEvents(options: RequestOptions & { onConnected?: () => void } = {}): AsyncIterable<TerminalEvent> {
    return this.sse.stream(this.transport.resolveUrl("/terminals/stream"), {
      signal: options.signal, decode: decodeTerminalEvent,
      onConnected: options.onConnected, reconnect: true, idleTimeoutMs: 35_000,
      noBodyMessage: "Terminal event stream response has no body",
    });
  }
}

function terminalPath(id: string): string {
  return `/terminals/${encodeURIComponent(id)}`;
}

function expectAcknowledgement(response: unknown, field: string): void {
  if (responseField(response, field) !== true) throw new Error(`Invalid terminal acknowledgement: ${field}`);
}
