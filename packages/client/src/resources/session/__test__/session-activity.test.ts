import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol";
import { VykorClient } from "../../../transport/http-client.js";

it("restores scoped activity with a fresh baseline and rejects another library", async () => {
  let count = 0;
  const baseline = (libraryID: string, cursor: number) =>
    ({ libraryID, cursor, delivery: "baseline", sessions: [], reminders: [] });
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/capabilities")) return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionActivity: 1 },
    });
    expect(new URL(url).pathname).toBe("/session-sidebar/activity");
    count++;
    expect(new Headers(init?.headers).get("Last-Event-ID")).toBe(
      count === 1 ? "library-a:8" : count <= 3 ? "library-a:9" : "library-a:10",
    );
    if (count === 2) throw new TypeError("network reset");
    const data = baseline(count <= 3 ? "library-a" : "library-b", count === 1 ? 9 : 10);
    const frame = (delivery: string) =>
      `id: ${data.libraryID}:${data.cursor}\ndata: ${JSON.stringify({ ...data, delivery })}\n\n`;
    const body = count === 1 ? frame("catchup") : count === 3 ? frame("catchup") + frame("baseline") : frame("baseline");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const client = new VykorClient({ baseUrl: "http://localhost:4321", fetch });
  const stream = client.session.activity({ resume: "library-a:8" })[Symbol.asyncIterator]();
  expect((await stream.next()).value).toMatchObject({ delivery: "catchup", cursor: 9 });
  expect((await stream.next()).value).toMatchObject({ delivery: "catchup", cursor: 10 });
  expect((await stream.next()).value).toEqual(baseline("library-a", 10));
  await expect(stream.next()).rejects.toMatchObject({ status: 409 });
});
