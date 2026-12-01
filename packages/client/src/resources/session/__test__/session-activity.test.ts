import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol";
import { VykorClient } from "../../../transport/http-client.js";

it("restores scoped activity with a fresh baseline and rejects another library", async () => {
  let count = 0;
  const baseline = (libraryID: string, cursor: number) => ({ libraryID, cursor, delivery: "baseline", sessions: [] });
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const url = String(input);
    if (url.endsWith("/capabilities")) return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionActivity: 1 },
    });
    expect(new URL(url).pathname).toBe("/session-sidebar/activity");
    count++;
    if (count === 2) throw new TypeError("network reset");
    const data = count === 1 ? baseline("library-a", 1)
      : count === 3 ? baseline("library-a", 3) : baseline("library-b", 3);
    return new Response(`data: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const client = new VykorClient({ baseUrl: "http://localhost:4321", fetch });
  const stream = client.session.activity()[Symbol.asyncIterator]();
  expect((await stream.next()).value).toEqual(baseline("library-a", 1));
  expect((await stream.next()).value).toEqual(baseline("library-a", 3));
  await expect(stream.next()).rejects.toMatchObject({ status: 409 });
});
