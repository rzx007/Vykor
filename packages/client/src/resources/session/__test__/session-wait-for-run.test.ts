import { expect, it, vi } from "vitest";
import {
  CURRENT_PROTOCOL_VERSION, VykorClient, type SessionEventRecord, type SessionRunRecord, type SessionStateSnapshot,
} from "../../../index.js";

const sessionID = "session-1";
const target = { sessionID, runID: "target" };
const token = "vks1_" + "a".repeat(64);

function run(id: string, status: SessionRunRecord["status"]): SessionRunRecord {
  return { id, sessionId: sessionID, inputId: `input-${id}`, status, metadata: {}, createdAt: 1, updatedAt: 2 };
}

function snapshot(cursor: number, ...runs: SessionRunRecord[]): SessionStateSnapshot {
  return {
    cursor, runs,
    session: { id: sessionID, cwd: "/repo", title: "Session", model: "fixture", status: "idle", metadata: {}, createdAt: 1, updatedAt: 2 },
    inputs: [], attempts: [], tasks: [], permissions: [],
    messages: [
      { id: "answer", sessionId: sessionID, seq: 1, role: "assistant", runId: "target", metadata: {}, createdAt: 1, updatedAt: 2 },
      { id: "other-answer", sessionId: sessionID, seq: 2, role: "assistant", runId: "other", metadata: {}, createdAt: 1, updatedAt: 2 },
      { id: "discarded-answer", sessionId: sessionID, seq: 3, role: "assistant", runId: "target", metadata: {}, createdAt: 1, updatedAt: 2 },
    ],
    parts: [
      { id: "final-text", sessionId: sessionID, messageId: "answer", seq: 1, type: "text", status: "completed", text: "Recovered answer", metadata: {}, createdAt: 1, updatedAt: 2 },
      { id: "other-text", sessionId: sessionID, messageId: "other-answer", seq: 2, type: "text", status: "completed", text: "Another run", metadata: {}, createdAt: 1, updatedAt: 2 },
      {
        id: "discarded-text", sessionId: sessionID, messageId: "discarded-answer", seq: 3, type: "text", status: "completed",
        text: "Obsolete answer", metadata: { modelGeneration: { generationId: "generation-1", attempt: 1, superseded: true } },
        createdAt: 1, updatedAt: 2,
      },
    ],
  };
}

function fixture(respond: (url: URL, request: Request) => Response, library = () => "original-library") {
  const requests: Request[] = [];
  const client = new VykorClient({
    baseUrl: "http://daemon.test", token,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const url = new URL(request.url);
      if (url.pathname === "/capabilities") {
        return Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } });
      }
      if (url.pathname === "/session-sidebar/library") return Response.json({ id: library() });
      return respond(url, request);
    },
  });
  return { client, requests };
}

function terminalEvent(seq: number, value: SessionRunRecord): Uint8Array {
  const event: SessionEventRecord = {
    id: `event-${seq}`, seq, schemaVersion: 1, sessionId: sessionID, type: "session.run.updated", payload: { run: value }, createdAt: seq,
  };
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
}

it("recovers the requested run and its messages from a fresh scoped snapshot after disconnection", async () => {
  let disconnected = false;
  const { client, requests } = fixture(url => {
    if (url.pathname === `/sessions/${sessionID}/state`) {
      expect(url.searchParams.get("partView")).toBe("summary");
      return Response.json(disconnected
        ? snapshot(5, run("target", "completed"), run("other", "completed"))
        : snapshot(1, run("target", "running"), run("other", "completed")));
    }
    expect(url.pathname).toBe("/events/stream");
    expect(url.searchParams.get("sessionId")).toBe(sessionID);
    expect(url.searchParams.get("cursor")).toBe("1");
    disconnected = true;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new TypeError("connection lost")); },
    }));
  });

  const result = await client.session.waitForRun(target, { signal: AbortSignal.timeout(2_000) });

  expect(result.run).toMatchObject({ id: "target", status: "completed" });
  expect(result.messages.map(({ message, parts }) => [message.id, parts.map(part => part.text)])).toEqual([
    ["answer", ["Recovered answer"]],
  ]);
  const libraryReads = requests.filter(request => new URL(request.url).pathname === "/session-sidebar/library");
  expect(libraryReads.map(request => request.headers.get("authorization"))).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
});

it.each(["target", "constructor"])("cancels local observation of %s with the caller's reason", async runID => {
  const abort = new AbortController();
  const reason = new Error("stop waiting for the run");
  let activeConnection: Request | undefined;
  const { client, requests } = fixture((url, request) => {
    if (url.pathname === `/sessions/${sessionID}/state`) return Response.json(snapshot(1, run("target", "running")));
    expect(url.pathname).toBe("/events/stream");
    activeConnection = request;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        request.signal.addEventListener("abort", () => controller.error(request.signal.reason), { once: true });
      },
    }));
  });

  const pending = client.session.waitForRun({ sessionID, runID }, { signal: abort.signal }).catch(error => error);
  await vi.waitFor(() => expect(activeConnection).toBeDefined());
  abort.abort(reason);

  expect(await pending).toBe(reason);
  expect(activeConnection?.signal.aborted).toBe(true);
  expect(requests.every(request => request.method === "GET")).toBe(true);
});

it("resolves concurrent waiters in the same session only for their respective runs", async () => {
  const { client } = fixture(url => {
    if (url.pathname === `/sessions/${sessionID}/state`) {
      return Response.json(snapshot(1, run("target", "running"), run("other", "pending")));
    }
    expect(url.pathname).toBe("/events/stream");
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(terminalEvent(2, run("other", "failed")));
        controller.enqueue(terminalEvent(3, run("target", "interrupted")));
        controller.close();
      },
    }));
  });
  const signal = AbortSignal.timeout(2_000);

  const [targetResult, otherResult] = await Promise.all([
    client.session.waitForRun(target, { signal }),
    client.session.waitForRun({ sessionID, runID: "other" }, { signal }),
  ]);

  expect(targetResult.run).toMatchObject({ id: "target", status: "interrupted" });
  expect(targetResult.messages.map(({ message }) => message.id)).toEqual(["answer"]);
  expect(otherResult.run).toMatchObject({ id: "other", status: "failed" });
  expect(otherResult.messages.map(({ message }) => message.id)).toEqual(["other-answer"]);
});

it("rejects a run from a replacement session library after reconnecting", async () => {
  let libraryID = "original-library";
  const { client, requests } = fixture(url => {
    if (url.pathname === `/sessions/${sessionID}/state`) {
      return Response.json(libraryID === "original-library"
        ? snapshot(1, run("target", "running"))
        : snapshot(5, run("target", "completed")));
    }
    expect(url.pathname).toBe("/events/stream");
    libraryID = "replacement-library";
    return new Response("");
  }, () => libraryID);

  await expect(client.session.waitForRun(target, { signal: AbortSignal.timeout(2_000) }))
    .rejects.toMatchObject({ name: "VykorApiError", status: 409 });
  expect(requests.filter(request => new URL(request.url).pathname === `/sessions/${sessionID}/state`)).toHaveLength(1);
});
