import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it.each([true, false])("checks the authenticated library before recovering a scoped stream (same library: %s)", async same => {
  const token = "vks1_" + "b".repeat(64);
  const session = {
    id: "s1", cwd: "/repo", title: "Saved", model: "fixture", status: "idle",
    createdAt: 1, updatedAt: 1, metadata: {},
  };
  const snapshot = (cursor: number) => ({
    cursor, session, messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [],
  });
  const event = {
    id: "e2", seq: 2, schemaVersion: 1, type: "session.updated", sessionId: "s1", createdAt: 2,
    payload: { session: { ...session, title: "Changed between snapshot and stream" } },
  };
  let identities = 0;
  let snapshots = 0;
  const client = new VykorClient({
    baseUrl: "http://daemon.test", token,
    fetch: vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/capabilities")
        return Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } });
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      expect(url.toString()).not.toContain(token);
      if (url.pathname === "/session-sidebar/library") {
        identities++;
        return Response.json({ id: identities === 1 || same ? "one" : "two" });
      }
      if (url.pathname === "/sessions/s1/state") return Response.json(snapshot(++snapshots === 1 ? 1 : 4));
      expect(url.pathname).toBe("/events/stream");
      expect(url.searchParams.get("sessionId")).toBe("s1");
      expect(url.searchParams.get("cursor")).toBe("1");
      const frame = `id: 2\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      return new Response(frame + frame, { headers: { "content-type": "text/event-stream" } });
    }),
  });
  const abort = new AbortController();
  const iter = client.session.subscribe({ sessionID: session.id, signal: abort.signal })[Symbol.asyncIterator]();
  expect((await iter.next()).value).toMatchObject({ libraryID: "one", cursor: 1, status: "connected" });
  expect((await iter.next()).value).toMatchObject({ cursor: 2, session: { title: event.payload.session.title } });
  expect((await iter.next()).value).toMatchObject({ cursor: 2, status: "reconnecting" });
  if (same) {
    expect((await iter.next()).value).toMatchObject({ libraryID: "one", cursor: 4, status: "connected" });
    expect(snapshots).toBe(2);
  } else {
    await expect(iter.next()).rejects.toMatchObject({ status: 409 });
    expect(snapshots).toBe(1);
  }
  abort.abort();
  expect((await iter.next()).done).toBe(true);
});
