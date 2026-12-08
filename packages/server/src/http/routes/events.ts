import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { publicPartEvent } from "../mappers/part-wire-view.js";

import type { ActivityReminder, SessionEventRecord } from "@vykor/protocol";
import { matchesSessionEventScope } from "@vykor/domain-contracts/sessions";

import type { ApplicationEventService, ApplicationEventStreamOptions } from "../../application/events/application-event-service.js";
import type { SessionAccess } from "../control/session-access.js";
import {
  SSE_HEADERS,
  jsonResponse,
  readCursor,
  readEventCursor,
  readLimit,
} from "../support.js";

interface HttpEventClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
  abort: AbortController;
  heartbeat?: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

interface PendingEvent {
  outcome?: { next: IteratorResult<SessionEventRecord> } | { error: unknown };
}

/** 把 Application 的异步事件流翻译成 HTTP SSE；这里不再负责事件分发。 */
export class HttpEventHub {
  private readonly encoder = new TextEncoder();
  private readonly clients = new Set<HttpEventClient>();
  private readonly generation = randomUUID();

  constructor(private readonly events: ApplicationEventService, private readonly bootCursor = 0) {}

  get clientCount(): number {
    return this.clients.size;
  }

  createRoutes(access?: SessionAccess): Hono {
    return new Hono()
      .get("/", (c) => {
        const sessionId = c.req.query("sessionId");
        const denied = access?.checkViewTarget(c.req.raw, sessionId);
        if (denied) return denied;
        return jsonResponse({
          events: this.events.list({
            afterSeq: readCursor(c),
            sessionId,
            includeGlobal: access?.sessionFilter(c.req.raw) === undefined,
            limit: readLimit(c.req.query("limit")),
          }).map(event => publicPartEvent(event, c.req.query("partView") === "summary")),
        });
      })
      .get("/stream", (c) => {
        const sessionId = c.req.query("sessionId");
        const check = () => access?.checkViewTarget(c.req.raw, sessionId);
        const includeGlobal = access?.sessionFilter(c.req.raw) === undefined;
        return this.open({
          after: readEventCursor(c), sessionId, includeGlobal,
          signal: access?.streamSignal(c.req.raw) ?? c.req.raw.signal,
        }, check, event => {
          const deletion = !includeGlobal && event.type === "session.deleted"
            && Array.isArray(event.payload.sessionIds)
            && event.payload.sessionIds.length === 1 && event.payload.sessionIds[0] === sessionId;
          return {
            deletion,
            frame: `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(publicPartEvent(event, c.req.query("partView") === "summary"))}\n\n`,
          };
        });
      });
  }

  agentStatus(request: Request, access: SessionAccess, sessionId: string,
    read: () => { sessionID: string; status: string; needsInput: boolean }): Response {
    const frame = () => `data: ${JSON.stringify(read())}\n\n`;
    return this.open({
      liveFilter: event => matchesSessionEventScope(event, sessionId, false) &&
        (event.type === "session.updated" || event.type === "session.deleted" || event.type.startsWith("permission.")),
      signal: access.streamSignal(request),
    }, () => access.checkViewTarget(request, sessionId), () => ({ frame: frame() }), frame);
  }

  sessionActivity<T extends { libraryID: string; cursor: number }>(
    request: Request,
    access: SessionAccess,
    matches: NonNullable<ApplicationEventStreamOptions["liveFilter"]>,
    baseline: (cursor: number) => T,
    change: (event: SessionEventRecord) => T | undefined,
    replay: {
      reminder: (event: SessionEventRecord) => ActivityReminder | undefined;
      empty: { sessions: [] } | { runs: [] };
    },
  ): Response {
    const generation = this.generation;
    const frame = (data: T | { libraryID: string; cursor: number; delivery: "catchup" }, reminders: ActivityReminder[], rewound = false) =>
      `id: ${data.libraryID}:${generation}:${data.cursor}\ndata: ${JSON.stringify({ ...data, generation, reminders, ...(rewound && { rewound }) })}\n\n`;
    const token = request.headers.get("Last-Event-ID");
    const [library, previousGeneration, previousCursor] = token?.split(":") ?? [];
    const bootCursor = this.bootCursor;
    const events = this.events;
    let through = 0;
    return this.open(
      { liveFilter: matches, signal: access.streamSignal(request) },
      () => access.checkLifetime(request),
      event => {
        const update = event.seq > through ? change(event) : undefined;
        const reminder = update ? replay.reminder(event) : undefined;
        return { frame: update ? frame(update, reminder ? [reminder] : []) : ": keepalive\n\n" };
      },
      undefined,
      function* () {
        const snapshot = baseline(events.checkpoint());
        through = snapshot.cursor;
        const seq = Number(previousCursor);
        let rewound = false;
        if (library === snapshot.libraryID && previousGeneration && /^\d+$/.test(previousCursor ?? "") &&
            Number.isSafeInteger(seq)) {
          // After a restart, include anything written since this boot, even if restored sequence numbers were reused.
          let after = previousGeneration === generation ? seq : Math.min(seq, bootCursor);
          rewound = after < seq;
          while (after < through) {
            const page = events.list({ afterSeq: after, limit: 128 }).filter(event => event.seq <= through);
            if (!page.length) break;
            after = page.at(-1)!.seq;
            const reminders = page.flatMap(event => {
              const reminder = replay.reminder(event);
              return reminder ? [reminder] : [];
            });
            yield frame({ ...replay.empty, libraryID: snapshot.libraryID, cursor: after, delivery: "catchup" }, reminders, rewound);
            rewound = false;
          }
        }
        yield frame(snapshot, [], rewound);
      },
    );
  }

  private open(
    options: ApplicationEventStreamOptions,
    check: () => Response | undefined,
    project: (event: SessionEventRecord) => { frame: string; deletion?: boolean },
    initial: (cursor: number) => string | Promise<string> = () => ": connected\n\n",
    opening?: (cursor: number) => Iterator<string>,
  ): Response {
    const rejected = check();
    if (rejected) return rejected;
    const abort = new AbortController();
    const subscription = this.events.subscribe({
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal,
    });
    let client: HttpEventClient | undefined;
    const iterator = subscription.stream[Symbol.asyncIterator]();
    let pending: PendingEvent | undefined;
    let wake: (() => void) | undefined;
    let connected = false;
    const initialFrames = opening?.(subscription.snapshotCursor);

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const terminate = () => {
          if (!client || !this.clients.has(client)) return;
          try {
            if (subscription.signal.reason instanceof Error && subscription.signal.reason.name !== "AbortError") {
              controller.error(subscription.signal.reason);
            } else controller.close();
          } finally { this.removeClient(client); }
        };
        client = { controller, abort, cleanup: () => {
          subscription.signal.removeEventListener("abort", terminate);
          wake?.();
          wake = undefined;
          pending = undefined;
        } };
        this.clients.add(client);
        subscription.signal.addEventListener("abort", terminate, { once: true });
        if (subscription.signal.aborted) terminate();
      },
      pull: async (controller) => {
        if (!client || !this.clients.has(client)) return;
        try {
          if (initialFrames && !connected) {
            if (check()) { abort.abort(); return; }
            const next = initialFrames.next();
            if (!next.done) {
              controller.enqueue(this.encoder.encode(next.value));
              return;
            }
            connected = true;
          }
          if (!connected) {
            connected = true;
            const frame = await initial(subscription.snapshotCursor);
            if (!this.clients.has(client)) return;
            if (check()) { abort.abort(); return; }
            controller.enqueue(this.encoder.encode(frame));
            return;
          }
          // 每条 next 只注册一次完成处理；心跳只替换当前 read 的唤醒，不给 next 累积回调。
          if (!pending) {
            const current: PendingEvent = {};
            pending = current;
            void iterator.next().then(
              next => { current.outcome = { next }; wake?.(); },
              error => { current.outcome = { error }; wake?.(); },
            );
          }
          const current = pending;
          if (!current.outcome) await new Promise<void>(resolve => {
            wake = resolve;
            client!.heartbeat = setTimeout(() => resolve(undefined), 15_000);
            client!.heartbeat.unref?.();
          });
          if (!this.clients.has(client)) return;
          const outcome = current.outcome;
          const nextEvent = outcome && "next" in outcome && !outcome.next.done ? outcome.next.value : undefined;
          const projected = nextEvent && project(nextEvent);
          const deletion = projected?.deletion;
          const denied = check();
          // An established stream may report its own deletion after the target disappears.
          // Revocation and expiry still abort through streamSignal, and 401 is never bypassed.
          if (denied && !(denied.status === 403 && deletion)) { abort.abort(); return; }
          if (!outcome) {
            controller.enqueue(this.encoder.encode(": keepalive\n\n"));
          } else {
            pending = undefined;
            if ("error" in outcome) throw outcome.error;
            const next = outcome.next;
            if (next.done) { controller.close(); this.removeClient(client); return; }
            if (projected) controller.enqueue(this.encoder.encode(projected.frame));
            if (deletion) { controller.close(); this.removeClient(client); }
          }
        } catch (error) {
          if (this.clients.has(client)) { controller.error(error); this.removeClient(client); }
        } finally {
          wake = undefined;
          if (client.heartbeat) clearTimeout(client.heartbeat);
          client.heartbeat = undefined;
        }
      },
      cancel: () => {
        if (client) this.removeClient(client);
      },
    }, { highWaterMark: 0 });

    return new Response(stream, { status: 200, headers: SSE_HEADERS });
  }

  closeClients(): void {
    for (const client of [...this.clients]) {
      try {
        client.controller.close();
      } catch {
        // Client may already be gone.
      }
      this.removeClient(client);
    }
  }

  private removeClient(client: HttpEventClient): void {
    if (client.heartbeat) clearTimeout(client.heartbeat);
    this.clients.delete(client);
    client.cleanup();
    client.abort.abort();
  }
}
