import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { VykorClient } from "@rzx/client";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { SessionEventPublisher } from "../../../packages/server/src/application/session/transcript/session-event-publisher.js";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

it("recovers a scoped chat on one SSE connection, including deltas racing the snapshot", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vykor-event-recovery-"));
  const server = new VykorHttpServer({ storePath: join(cwd, "session.db"), token: "instance", logger: () => {} });
  const abort = new AbortController();
  try {
    await server.application.ready();
    const { store, application } = server;
    const project = await application.projects.inspect(cwd);
    const session = store.sessions.create({ id: "s", cwd, model: "test", projectId: project.id });
    store.conversations.createMessage({ id: "m", sessionId: "s", role: "assistant" });
    store.conversations.upsertMessagePart({ id: "p", sessionId: "s", messageId: "m", type: "text", status: "running", text: "" });
    const grant = await server.app.request("/session-access", {
      method: "POST", headers: { authorization: "Bearer instance", "content-type": "application/json",
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
      body: JSON.stringify({ projectIds: [project.id] }),
    });
    expect(grant.status).toBe(201);
    const publisher = new SessionEventPublisher(store.conversations, application.events);
    const append = (delta: string) => publisher.publish(store.incrementalOutput.appendMessagePartDelta({
      sessionId: "s", messageId: "m", partId: "p", field: "text", delta,
    }));
    const change = () => {
      const before = publisher.checkpoint();
      const event = store.conversations.appendEvent({ type: "session.updated", sessionId: "s", payload: { session } });
      publisher.publishSince(before);
      return event.seq;
    };
    let late = 0;
    let snapshots = 0;
    let streams = 0;
    const client = new VykorClient({
      baseUrl: "http://daemon.test", token: (await grant.json()).token,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        // 第二次积压发生在恢复请求途中。这一份快照已包含两次积压的全部正文。
        if (url.pathname === "/sessions/s/state" && ++snapshots === 2) {
          late = change();
          for (let i = 0; i < 1200; i++) append("乙");
        }
        const response = await server.app.request(url.toString(), init);
        if (url.pathname === "/events/stream" && ++streams === 1) append("始");
        return response;
      },
    });
    const updates = client.session.subscribe({ sessionID: "s", signal: abort.signal })[Symbol.asyncIterator]();
    const check = async (text: string) => {
      const next = await updates.next();
      expect(next.value).toMatchObject({ status: "connected", libraryID: store.libraryId, parts: [{ text }] });
    };
    await check("");
    append("初"); // 快照已经返回，订阅尚未建立。
    await check("初始");
    const early = change();
    for (let i = 0; i < 10_000; i++) append("甲");
    const recovered = "初始" + "甲".repeat(10_000) + "乙".repeat(1200);
    expect((await updates.next()).value).toMatchObject({ status: "connected", event: { seq: early } });
    expect((await updates.next()).value).toMatchObject({ status: "connected", event: { seq: late } });
    await check(recovered);
    append("尾");
    await check(recovered + "尾");
    expect([streams, snapshots]).toEqual([1, 2]);
    await updates.return?.();
    expect(application.events.subscriberCount).toBe(0);
  } finally {
    abort.abort();
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);
