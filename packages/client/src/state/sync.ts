/**
 * 唯一同步流程：单会话先取快照，全局先补历史；断流后退避重连。
 * 会话必须刷新快照成功后才重新开流，恢复未持久化的临时正文。
 */
import {
  applyEvent,
  applyEvents,
  applySessionSnapshot,
  createInitialClientState,
  UnsupportedSessionEventSchemaVersionError,
} from "./reducer.js";
import { applySessionStreamEvent, applySessionStreamSnapshot } from "./session-stream-state.js";
import { IncompatibleProtocolError } from "../protocol/protocol-client.js";
import { VykorApiError } from "../transport/http-transport.js";
import type {
  EventSyncOptions, ListEventsOptions, VykorClientState, SessionEventRecord,
  SessionStateSnapshot, SyncEventUpdate,
} from "../types/index.js";

export type EventStreamOptions = EventSyncOptions & {
  transportReconnect?: boolean;
  agentParentId?: string;
  agentTaskId?: string;
};
// 此键不从 SDK 入口导出，普通 events.stream 调用只会收到事件记录。
export const sessionRecovery = Symbol("sessionRecovery");
export type SessionStreamOptions = EventStreamOptions & { sessionId: string; [sessionRecovery]: { libraryID?: string } };
export type SessionStreamFrame = SessionEventRecord | { sessionId: string; through: number };

export interface SyncEventsClient {
  sessions: {
    getState(sessionId: string, options?: { signal?: AbortSignal; partView?: "summary" }): Promise<SessionStateSnapshot>;
  };
  events: {
    list(options?: ListEventsOptions & { signal?: AbortSignal }): Promise<SessionEventRecord[]>;
    stream(options: SessionStreamOptions): AsyncIterable<SessionStreamFrame>;
    stream(options?: EventStreamOptions): AsyncIterable<SessionEventRecord>;
  };
}

type GlobalEventReducer = (state: VykorClientState, event: SessionEventRecord) => VykorClientState;
const DEFAULT_RECONNECT_DELAY_MS = (attempt: number): number =>
  Math.min(30_000, 250 * 2 ** Math.max(0, attempt));
/** 服务端 keepalive 每 15s 一次，迭代接口保留 4 倍余量。 */
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 60_000;
const EVENT_REPLAY_PAGE_SIZE = 128;

export function hydrateState(events: Iterable<SessionEventRecord>): VykorClientState {
  return applyEvents(createInitialClientState(), events);
}

/** 公开迭代接口保留原有默认空闲超时和全局 replay 结束标记。 */
export async function* syncEvents(
  client: SyncEventsClient,
  options: EventSyncOptions & { globalReducer?: GlobalEventReducer } = {},
): AsyncIterable<SyncEventUpdate> {
  yield* runEventSync(client, {
    ...options,
    // 会话迭代接口从完整快照开始；只有全局 replay 使用调用方游标。
    cursor: options.sessionId ? undefined : options.cursor,
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  });
}

/** @internal 共用算法。控制器只提供初始状态，消费更新并适配连接状态。 */
export async function* runEventSync(
  client: SyncEventsClient,
  options: EventSyncOptions & { globalReducer?: GlobalEventReducer },
  initialState: VykorClientState = createInitialClientState(),
  onLiveEvent?: () => void,
): AsyncIterable<SyncEventUpdate> {
  let state = initialState;
  let cursor = Math.max(0, options.cursor ?? 0, state.lastSeq);
  let libraryID: string | undefined;
  let requiredThrough = 0;
  let attempt = 0;
  const signal = options.signal;
  const delayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const reduce = options.sessionId ? applySessionStreamEvent : options.globalReducer ?? applyEvent;
  if (signal?.aborted) return;

  const refreshSession = async function* (initial: boolean): AsyncIterable<SyncEventUpdate> {
    const snapshot = await client.sessions.getState(options.sessionId!, {
      signal, partView: options.partView,
    });
    if (signal?.aborted) return;
    if (libraryID !== undefined && snapshot.libraryID !== libraryID)
      throw new VykorApiError("会话库已变化，请重新连接。", 409, null);
    // 初次 attach 按会话判断缓存新旧，不能被其他会话的较大游标挡住。
    const minimum = initial ? 0 : Math.max(cursor, requiredThrough);
    if (snapshot.session.id !== options.sessionId || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < minimum)
      throw new Error("后台快照与当前会话不同步。");
    // 快照包含当前状态，但不会逐条通知期间发生的业务事件。先补到快照的截止位置。
    if (requiredThrough) {
      yield* replayHistory(false, snapshot.cursor);
      if (signal?.aborted) return;
    }
    const next = initial ? applySessionSnapshot(state, snapshot) : applySessionStreamSnapshot(state, snapshot);
    state = Object.keys(next.eventsBySeq).length ? { ...next, eventsBySeq: {} } : next;
    cursor = Math.max(cursor, snapshot.cursor, state.lastSeq);
    libraryID = snapshot.libraryID;
    requiredThrough = 0;
    yield { state, source: "snapshot" };
  };

  const replayHistory = async function* (initial: boolean, through = Infinity): AsyncIterable<SyncEventUpdate> {
    let pageCursor = cursor;
    while (!signal?.aborted && pageCursor < through) {
      const page = await client.events.list({
        sessionId: options.sessionId, libraryID,
        cursor: pageCursor, limit: EVENT_REPLAY_PAGE_SIZE, partView: options.partView, signal,
      });
      if (signal?.aborted) return;
      for (const event of page) {
        if (signal?.aborted || event.seq > through) return;
        const before = state;
        state = reduce(state, event);
        // 每条成功应用后立即推进；后续应用失败不能回到整页起点。
        cursor = Math.max(cursor, event.seq, state.lastSeq);
        if (initial || state !== before) yield { event, state, source: options.sessionId ? "live" : "replay" };
      }
      const last = page.at(-1)?.seq ?? pageCursor;
      if (page.length < EVENT_REPLAY_PAGE_SIZE || last <= pageCursor) return;
      pageCursor = last;
    }
  };

  let initialSnapshot = Boolean(options.sessionId);
  try {
    if (!initialSnapshot) {
      yield* replayHistory(true);
      if (signal?.aborted) return;
      yield { state, source: "snapshot" };
    }

    while (!signal?.aborted) {
      try {
        if (options.sessionId) {
          yield* refreshSession(initialSnapshot);
          initialSnapshot = false;
        }
        if (signal?.aborted) return;
        const streamOptions = {
          cursor, signal, partView: options.partView,
          transportReconnect: false, idleTimeoutMs: options.idleTimeoutMs,
        };
        const stream = options.sessionId
          ? client.events.stream({ ...streamOptions, sessionId: options.sessionId, [sessionRecovery]: { libraryID } })
          : client.events.stream(streamOptions);
        for await (const event of stream) {
          if (signal?.aborted) return;
          if (!("seq" in event)) {
            if (event.sessionId !== options.sessionId || !Number.isSafeInteger(event.through) || event.through < 0)
              throw new Error("会话事件恢复位置无效。");
            if (event.through <= (state.snapshotCursorBySession[event.sessionId] ?? 0)) continue;
            // 在当前迭代位置等快照。若刷新失败，保留下限给重连重试，不向前移动游标。
            requiredThrough = event.through;
            yield* refreshSession(false);
            attempt = 0;
            if (signal?.aborted) return;
            continue;
          }
          onLiveEvent?.();
          if (signal?.aborted) return;
          attempt = 0;
          if (event.seq > cursor + 1 && !options.sessionId) {
            yield* replayHistory(false);
          }
          if (signal?.aborted) return;
          const before = state;
          state = reduce(state, event);
          cursor = Math.max(cursor, event.seq, state.lastSeq);
          if (state !== before) yield { event, state, source: "live" };
        }
      } catch (error) {
        if (error instanceof UnsupportedSessionEventSchemaVersionError || error instanceof IncompatibleProtocolError) throw error;
        if (isAbortError(error) || signal?.aborted) return;
        if (error instanceof VykorApiError) {
          const retryableStatus = [408, 425, 429].includes(error.status) ||
            (error.status >= 500 && error.status !== 501);
          if (!retryableStatus) throw error;
        } else if (initialSnapshot && !(error instanceof TypeError ||
          error instanceof Error && error.name === "TimeoutError")) {
          throw error;
        }
      }
      if (signal?.aborted) return;
      if (!initialSnapshot) yield { state, source: "reconnecting" };
      if (!(await waitForReconnect(delayMs(attempt), signal))) return;
      attempt += 1;
    }
  } catch (error) {
    if (!isAbortError(error) && !signal?.aborted) throw error;
  }
}

async function waitForReconnect(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(!signal?.aborted);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "name" in error && error.name === "AbortError");
}
