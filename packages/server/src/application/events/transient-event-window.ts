import { Buffer } from "node:buffer";
import type { SessionEventRecord } from "@vykor/domain-contracts/sessions";

// 字节按序列化后的 UTF-8 大小计，条数另行限制对象和索引开销。
const SESSION_LIMIT = 1024;
const SESSION_BYTES = 1024 * 1024;
const TOTAL_LIMIT = 4096;
const TOTAL_BYTES = 8 * SESSION_BYTES;
const MERGED_TEXT_BYTES = 64 * 1024;

interface Entry {
  event: SessionEventRecord;
  bytes: number;
}

/** 只保存无法从事件表补读的增量。同一条记录在全局和会话索引之间共享。 */
export class TransientEventWindow {
  private readonly entries = new Map<number, Entry>();
  private readonly sessions = new Map<string | undefined, { entries: Map<number, Entry>; bytes: number }>();
  private bytes = 0;

  constructor(private readonly onEvict: (event: SessionEventRecord) => void) {}

  append(event: SessionEventRecord): void {
    if (this.entries.has(event.seq)) return;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > SESSION_BYTES) {
      this.onEvict(event);
      return;
    }
    let session = this.sessions.get(event.sessionId);
    if (!session) {
      session = { entries: new Map(), bytes: 0 };
      this.sessions.set(event.sessionId, session);
    }
    const entry = { event, bytes };
    session.entries.set(event.seq, entry);
    this.entries.set(event.seq, entry);
    session.bytes += bytes;
    this.bytes += bytes;
    while (session.entries.size > SESSION_LIMIT || session.bytes > SESSION_BYTES) {
      this.evict(session.entries.values().next().value!);
    }
    while (this.entries.size > TOTAL_LIMIT || this.bytes > TOTAL_BYTES) {
      this.evict(this.entries.values().next().value!);
    }
  }

  private evict({ event, bytes }: Entry, notify = true): void {
    const session = this.sessions.get(event.sessionId)!;
    session.entries.delete(event.seq);
    session.bytes -= bytes;
    if (!session.entries.size) this.sessions.delete(event.sessionId);
    this.entries.delete(event.seq);
    this.bytes -= bytes;
    if (notify) this.onEvict(event);
  }

  removeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) for (const entry of session.entries.values()) this.evict(entry, false);
  }

  list(after: number, through: number, sessionId: string | undefined, limit: number, mergeAfter = Infinity): SessionEventRecord[] {
    if (after >= through) return [];
    // 连续输出时只取当前一条，不反复扫描窗口。
    if (after + 1 === through) {
      const entry = this.entries.get(through);
      return entry ? [entry.event] : [];
    }
    const entries = sessionId && !this.sessions.has(undefined) ? this.sessions.get(sessionId)?.entries : this.entries;
    if (!entries) return [];
    // 暂停在 Map 迭代器上会保留扩容前的旧表及其已淘汰的数据。交付前先结束遍历。
    const page: SessionEventRecord[] = [];
    let textBytes = 0;
    for (const { event } of entries.values()) {
      if (event.seq > through) break;
      if (event.seq <= after) continue;
      // 只合并当前读者的相邻输出，不修改共享记录，也不跨过持久事件或快照。
      const last = page.at(-1);
      const b = event.payload;
      const bytes = event.seq > mergeAfter && typeof b.delta === "string" ? Buffer.byteLength(b.delta) : 0;
      if (last && last.seq > mergeAfter && last.seq + 1 === event.seq &&
          last.sessionId === event.sessionId && last.type === event.type) {
        const a = last.payload;
        if (event.type === "session.message.part.delta" && a.partId && a.partId === b.partId &&
            a.messageId === b.messageId && a.field === b.field && typeof a.delta === "string" &&
            typeof b.delta === "string" && textBytes + bytes <= MERGED_TEXT_BYTES) {
          page[page.length - 1] = { ...event, payload: { ...b, delta: a.delta + b.delta } };
          textBytes += bytes;
          continue;
        }
        if (event.type === "session.run.updated") {
          const id = (a.run as { id?: string } | undefined)?.id;
          if (id && id === (b.run as { id?: string } | undefined)?.id) {
            page[page.length - 1] = event;
            continue;
          }
        }
      }
      textBytes = bytes;
      page.push(event);
      if (page.length === limit) break;
    }
    return page;
  }

  clear(): void {
    this.entries.clear();
    this.sessions.clear();
    this.bytes = 0;
  }
}
