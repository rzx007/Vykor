import type { SessionEventRecord } from "@vykor/domain-contracts/sessions";
import { matchesSessionEventScope } from "@vykor/domain-contracts/sessions";
import { TransientEventWindow } from "./transient-event-window.js";

export interface ApplicationEventStore {
  listEvents(options?: {
    afterSeq?: number;
    sessionId?: string;
    includeGlobal?: boolean;
    limit?: number;
  }): SessionEventRecord[];
  latestEventSeq(): number;
  afterCommit?(work: () => void): void;
  onHistoryRemoved?(listener: (sessionId: string, through: number, reason: "deleted" | "pruned") => void): () => void;
}

export interface ApplicationEventStreamOptions {
  after?: number;
  sessionId?: string;
  includeGlobal?: boolean;
  /** 只观察订阅后的持久事件，交给 HTTP 投影为活动摘要或状态。 */
  liveFilter?: (event: SessionEventRecord) => boolean;
  /** 活动投影只在已显示的会话丢失历史时重建。 */
  observesHistory?: (sessionId: string) => boolean;
  durableOnly?: boolean;
  signal?: AbortSignal;
}

export interface SessionResync {
  kind: "resync_required";
  sessionId: string;
  through: number;
}

export type ApplicationEventFrame = SessionEventRecord | SessionResync;

export interface ApplicationEventSubscription<T = SessionEventRecord> {
  /** 建立订阅时的存储游标，包含仅在内存中更新的正文。 */
  snapshotCursor: number;
  signal: AbortSignal;
  stream: AsyncIterable<T>;
}

interface Subscriber {
  options: ApplicationEventStreamOptions;
  /** 已检查的区间可能包含不属于该订阅的事件或预留空号。 */
  scanned: number;
  /** 交给迭代器调用方的最后一条，不代表客户端已应用。 */
  delivered: number;
  available: number;
  durableThrough: number;
  liveAfter: number;
  recoverSession?: string;
  recoverThrough: number;
  wake?: () => void;
  stalled?: ReturnType<typeof setTimeout>;
  termination: AbortController;
  cleanup: () => void;
}

const EVENT_PAGE_SIZE = 128;

function eventView(event: SessionEventRecord, sessionId?: string, includeGlobal = true): SessionEventRecord {
  return !includeGlobal && event.type === "session.deleted"
    ? { ...event, payload: { sessionIds: [sessionId] } }
    : event;
}

export class ApplicationEventBackpressureError extends Error {
  constructor(readonly lastConsumedCursor: number, message = "Transient event history is no longer available; refresh the session snapshot") {
    super(message);
    this.name = "ApplicationEventBackpressureError";
  }
}

export class ApplicationEventHistoryError extends Error {
  constructor(readonly lastConsumedCursor: number) {
    super("Unread session history was pruned");
    this.name = "ApplicationEventHistoryError";
  }
}

/** 持久事件由读取方按页取回。只有没有进入事件表的临时增量需要共享窗口。 */
export class ApplicationEventService {
  private readonly subscribers = new Set<Subscriber>();
  private readonly transient = new TransientEventWindow(event => this.evicted(event));
  private readonly lostThrough = new Map<string, number>();
  private readonly stopWatching?: () => void;
  private unknownThrough: number;
  private lastSnapshotCursor = 0;
  private historyVersion = 0;
  private closed = false;

  constructor(private readonly store: ApplicationEventStore) {
    // 启动前的临时增量不在当前窗口中，包括同一库重启后保留的未完成正文。
    this.unknownThrough = this.checkpoint();
    this.stopWatching = store.onHistoryRemoved?.((id, through, reason) => {
      this.historyVersion++;
      this.rememberGap(id, through);
      if (reason === "deleted") {
        // 旧订阅按正常顺序读到删除通知，新订阅不能读到同名旧会话的正文。
        this.transient.removeSession(id);
        return;
      }
      for (const subscriber of this.subscribers) {
        const { sessionId, liveFilter, observesHistory } = subscriber.options;
        if (subscriber.scanned >= through || (sessionId && sessionId !== id)) continue;
        if (liveFilter && !observesHistory?.(id)) continue;
        if (subscriber.recoverSession) {
          subscriber.recoverThrough = Math.max(through, subscriber.available);
          this.notify(subscriber, through);
        } else this.terminate(subscriber, new ApplicationEventHistoryError(subscriber.delivered));
      }
    });
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  checkpoint(): number {
    return this.store.latestEventSeq();
  }

  /** 已包含在快照中的增量不能与后续正文拼在同一帧。 */
  markSnapshot(cursor: number): void {
    this.lastSnapshotCursor = cursor;
  }

  list(options: {
    afterSeq?: number;
    sessionId?: string;
    includeGlobal?: boolean;
    limit?: number;
  } = {}): SessionEventRecord[] {
    return this.store.listEvents(options).map(event => eventView(event, options.sessionId, options.includeGlobal));
  }

  subscribe(options: ApplicationEventStreamOptions = {}): ApplicationEventSubscription {
    return this.open(options);
  }

  /** 只有能够用快照整体恢复单会话状态的消费者才接收控制帧。 */
  subscribeState(options: ApplicationEventStreamOptions & { sessionId: string }): ApplicationEventSubscription<ApplicationEventFrame> {
    return this.open(options, options.sessionId);
  }

  private open(options: ApplicationEventStreamOptions): ApplicationEventSubscription;
  private open(options: ApplicationEventStreamOptions, recoverSession: string): ApplicationEventSubscription<ApplicationEventFrame>;
  private open(options: ApplicationEventStreamOptions, recoverSession?: string): ApplicationEventSubscription<ApplicationEventFrame> {
    if (this.closed) throw new Error("Application event service is closed");
    const after = options.after ?? 0;
    const subscriber: Subscriber = {
      options, recoverSession, scanned: after, delivered: after, available: after, durableThrough: after,
      liveAfter: options.liveFilter || options.durableOnly ? Infinity : after,
      recoverThrough: 0, termination: new AbortController(), cleanup: () => {},
    };
    this.subscribers.add(subscriber);
    let snapshotCursor: number;
    try {
      snapshotCursor = this.checkpoint();
    } catch (error) {
      this.terminate(subscriber);
      throw error;
    }
    if (options.liveFilter) subscriber.scanned = subscriber.delivered = snapshotCursor;
    subscriber.durableThrough = Math.max(subscriber.durableThrough, snapshotCursor);
    this.notify(subscriber, snapshotCursor);
    if (recoverSession) {
      // 在快照请求与开流之间也可能有临时增量写入甚至被淘汰。
      if (Math.max(this.unknownThrough, this.lostThrough.get(recoverSession) ?? 0) > after)
        subscriber.recoverThrough = snapshotCursor;
    } else {
      subscriber.liveAfter = Math.max(subscriber.liveAfter, snapshotCursor);
    }
    const abort = () => this.terminate(subscriber);
    subscriber.cleanup = () => options.signal?.removeEventListener("abort", abort);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const iterator = this.stream(subscriber);
    return {
      snapshotCursor, signal: subscriber.termination.signal,
      // 原生生成器在首次 next 之前不会进入 finally，等待读取时 return 也排在 next 后面。
      stream: { [Symbol.asyncIterator]: () => ({
        next: () => iterator.next(),
        return: () => { abort(); return iterator.return(); },
      }) },
    };
  }

  broadcastSince(seq: number): void {
    this.afterCommit(() => {
      if (!this.subscribers.size) return;
      const through = this.checkpoint();
      if (through > seq) this.publishCommitted(through);
    });
  }

  private afterCommit(work: () => void): void {
    if (this.store.afterCommit) this.store.afterCommit(work);
    else work();
  }

  private publishCommitted(through: number): void {
    for (const subscriber of this.subscribers) {
      subscriber.durableThrough = Math.max(subscriber.durableThrough, through);
      this.notify(subscriber, through);
    }
  }

  /** 正文和工具进度显式标记为临时增量。兼容旧调用方传入的单条已保存记录。 */
  broadcastEvent(event: SessionEventRecord, source?: "transient"): void {
    this.afterCommit(() => {
      if (this.closed) return;
      if (!source && event.seq <= this.checkpoint() &&
          this.list({ afterSeq: event.seq - 1, limit: 1 })[0]?.id === event.id) {
        this.publishCommitted(event.seq);
      } else this.publishTransient(event);
    });
  }

  private publishTransient(event: SessionEventRecord): void {
    this.transient.append(event);
    for (const subscriber of this.subscribers) {
      // 可能同一次写入还产生了更早的持久事件，不能让临时增量越过它们。
      if (event.seq > subscriber.available + 1) {
        subscriber.durableThrough = Math.max(subscriber.durableThrough, event.seq - 1);
      }
      const { sessionId, includeGlobal } = subscriber.options;
      if (subscriber.durableThrough <= subscriber.scanned &&
          (event.seq <= subscriber.liveAfter || !matchesSessionEventScope(event, sessionId, includeGlobal)) &&
          subscriber.scanned === subscriber.available) {
        subscriber.scanned = subscriber.available = Math.max(subscriber.available, event.seq);
        continue;
      }
      this.notify(subscriber, event.seq);
    }
  }

  private notify(subscriber: Subscriber, through: number): void {
    subscriber.available = Math.max(subscriber.available, through);
    if (subscriber.scanned >= subscriber.available) return;
    // 只计未读积压的停滞时间，持续发布不能替代消费进展。
    if (!subscriber.stalled) {
      subscriber.stalled = setTimeout(() => {
        subscriber.stalled = undefined;
        if (subscriber.scanned < subscriber.available)
          this.terminate(subscriber, new ApplicationEventBackpressureError(subscriber.delivered, "Event reader stalled"));
      }, 60_000);
      subscriber.stalled.unref?.();
    }
    subscriber.wake?.();
    subscriber.wake = undefined;
  }

  private rememberGap(sessionId: string, seq: number): void {
    // 更早的快照在覆盖范围无法证明时重新校准。
    if (seq <= (this.lostThrough.get(sessionId) ?? 0)) return;
    this.lostThrough.delete(sessionId);
    this.lostThrough.set(sessionId, seq);
    if (this.lostThrough.size > 4096) {
      const [id, through] = this.lostThrough.entries().next().value!;
      this.unknownThrough = Math.max(this.unknownThrough, through);
      this.lostThrough.delete(id);
    }
  }

  private evicted(event: SessionEventRecord): void {
    if (event.sessionId) this.rememberGap(event.sessionId, event.seq);
    for (const subscriber of this.subscribers) {
      const { sessionId, includeGlobal } = subscriber.options;
      if (event.seq <= Math.max(subscriber.scanned, subscriber.liveAfter) ||
          !matchesSessionEventScope(event, sessionId, includeGlobal)) continue;
      if (subscriber.recoverSession) subscriber.recoverThrough = Math.max(subscriber.recoverThrough, event.seq);
      else this.terminate(subscriber, new ApplicationEventBackpressureError(subscriber.delivered));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopWatching?.();
    for (const subscriber of this.subscribers) this.terminate(subscriber);
    this.transient.clear();
    this.lostThrough.clear();
  }

  private readPage(subscriber: Subscriber, through: number): SessionEventRecord[] {
    const { scanned, durableThrough, liveAfter, options: { sessionId, includeGlobal } } = subscriber;
    const durable = scanned < durableThrough
      ? this.store.listEvents({ afterSeq: scanned, sessionId, includeGlobal, limit: EVENT_PAGE_SIZE })
      : [];
    const live = this.transient.list(Math.max(scanned, liveAfter), through, sessionId, EVENT_PAGE_SIZE,
      subscriber.recoverSession ? this.lastSnapshotCursor : undefined);
    if (!live.length) return durable;
    if (!durable.length) return live;
    return durable.concat(live).sort((a, b) => a.seq - b.seq).slice(0, EVENT_PAGE_SIZE);
  }

  private async *stream(subscriber: Subscriber): AsyncGenerator<ApplicationEventFrame, void> {
    const { signal } = subscriber.termination;
    const { sessionId, includeGlobal, liveFilter } = subscriber.options;
    try {
      while (!signal.aborted) {
        const through = subscriber.available;
        if (subscriber.scanned >= through) {
          clearTimeout(subscriber.stalled);
          subscriber.stalled = undefined;
          await new Promise<void>(resolve => { subscriber.wake = resolve; });
          continue;
        }
        if (subscriber.recoverThrough && subscriber.recoverSession) {
          // 仅跨过已确认缺失的区间，后续仍可交付的增量不能扩大恢复下限。
          subscriber.scanned = subscriber.recoverThrough;
          subscriber.recoverThrough = 0;
          subscriber.stalled?.refresh();
          yield { kind: "resync_required", sessionId: subscriber.recoverSession, through: subscriber.scanned };
          continue;
        }
        const version = this.historyVersion;
        const page = this.readPage(subscriber, through);
        // 满页只证明到最后一行，剩余记录在下一次读取时继续归并。
        const end = page.length === EVENT_PAGE_SIZE ? Math.min(through, page.at(-1)!.seq) : through;
        for (const event of page) {
          if (signal.aborted || subscriber.recoverThrough || version !== this.historyVersion || event.seq > end) break;
          if (event.seq <= subscriber.scanned) continue;
          subscriber.scanned = event.seq;
          if (liveFilter ? !liveFilter(event) : !matchesSessionEventScope(event, sessionId, includeGlobal)) continue;
          subscriber.delivered = event.seq;
          subscriber.stalled?.refresh();
          yield eventView(event, sessionId, includeGlobal);
        }
        if (!subscriber.recoverThrough && version === this.historyVersion) subscriber.scanned = Math.max(subscriber.scanned, end);
      }
      if (signal.reason instanceof ApplicationEventBackpressureError || signal.reason instanceof ApplicationEventHistoryError)
        throw signal.reason;
    } catch (error) {
      this.terminate(subscriber, error instanceof Error ? error : new Error("Application event stream failed"));
      throw error;
    } finally {
      this.terminate(subscriber);
    }
  }

  private terminate(subscriber: Subscriber, error?: Error): void {
    if (subscriber.termination.signal.aborted) return;
    clearTimeout(subscriber.stalled);
    subscriber.cleanup();
    this.subscribers.delete(subscriber);
    subscriber.wake?.();
    subscriber.wake = undefined;
    subscriber.termination.abort(error);
  }
}
