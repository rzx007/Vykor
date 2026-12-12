import type { SessionEventRecord } from "@vykor/protocol";
import { decodeSessionEventRecord } from "@vykor/protocol";
import type { HttpTransport } from "../../transport/http-transport.js";
import { responseArray, responseField } from "../../transport/http-transport.js";
import type { SseRawFrame, SseTransport } from "../../transport/sse-transport.js";
import { sessionRecovery, type EventStreamOptions, type SessionStreamOptions, type SessionStreamFrame } from "../../state/sync.js";
import type { ListEventsOptions } from "../../types/index.js";

function decodeSessionFrame(value: unknown, frame?: Readonly<SseRawFrame>): SessionStreamFrame {
  if (frame?.event !== "resync_required") return decodeSessionEventRecord(value);
  const sessionId = responseField(value, "sessionId");
  const through = responseField(value, "through");
  if (frame.id !== undefined || typeof sessionId !== "string" || typeof through !== "number")
    throw new Error("会话恢复通知无效。");
  return { sessionId, through };
}

export class EventResource {
  constructor(
    private readonly transport: HttpTransport,
    private readonly sse: SseTransport,
  ) {}

  /** `GET /events` — 用于 attach 时的历史 replay。 */
  async list(
    options: ListEventsOptions & { signal?: AbortSignal } = {},
  ): Promise<SessionEventRecord[]> {
    const { signal, ...query } = options;
    const response = await this.transport.request<unknown>(
      this.transport.path("/events", query),
      { signal },
    );
    return responseArray(response, "events", decodeSessionEventRecord);
  }

  /** @internal 单会话状态同步负责接收恢复通知并核实快照。 */
  stream(options: SessionStreamOptions): AsyncIterable<SessionStreamFrame>;
  stream(options?: EventStreamOptions): AsyncIterable<SessionEventRecord>;
  stream(options: EventStreamOptions | SessionStreamOptions = {}): AsyncIterable<SessionStreamFrame> {
    const recovery = options.sessionId && sessionRecovery in options ? options[sessionRecovery] : undefined;
    const query = {
      recovery: recovery ? "snapshot-v1" : undefined,
      libraryID: recovery?.libraryID,
      partView: options.partView,
      cursor: options.cursor,
      sessionId: options.sessionId,
      agentParentId: options.agentParentId,
      agentTaskId: options.agentTaskId,
    };
    return this.sse.stream<SessionStreamFrame>(
      this.transport.resolveUrl("/events/stream", query),
      {
        headers: this.transport.headers(),
        signal: options.signal,
        decode: recovery ? decodeSessionFrame : decodeSessionEventRecord,
        reconnect: !recovery && (options.transportReconnect ?? false),
        idleTimeoutMs: options.idleTimeoutMs,
      },
    );
  }
}
