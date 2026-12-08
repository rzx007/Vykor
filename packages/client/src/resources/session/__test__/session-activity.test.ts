import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol";
import { VykorClient } from "../../../transport/http-client.js";

it("restores scoped activity with a fresh baseline and rejects another library", async () => {
  let count = 0;
  const baseline = (libraryID: string, cursor: number, generation: string) =>
    ({ libraryID, generation, cursor, delivery: "baseline", sessions: [], reminders: [] });
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/capabilities")) return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
      features: { scopedSessionActivity: 1 },
    });
    expect(new URL(url).pathname).toBe("/session-sidebar/activity");
    count++;
    expect(new Headers(init?.headers).get("Last-Event-ID")).toBe(
      count === 1 ? "library-a:boot-a:8" : count <= 3 ? "library-a:boot-a:9" : "library-a:boot-b:3",
    );
    if (count === 2) throw new TypeError("network reset");
    const data = count === 1 ? baseline("library-a", 9, "boot-a")
      : count === 3 ? baseline("library-a", 3, "boot-b") : baseline("library-b", 3, "boot-c");
    const frame = `id: ${data.libraryID}:${data.generation}:${data.cursor}\ndata: ${JSON.stringify(data)}\n\n`;
    const replay = { ...data, delivery: "catchup", rewound: true };
    const page = `id: library-a:boot-b:3\ndata: ${JSON.stringify(replay)}\n\n`;
    return new Response(count === 3 ? page + frame : frame, { headers: { "content-type": "text/event-stream" } });
  });
  const client = new VykorClient({ baseUrl: "http://localhost:4321", fetch });
  const stream = client.session.activity({ resume: "library-a:boot-a:8" })[Symbol.asyncIterator]();
  expect((await stream.next()).value).toEqual(baseline("library-a", 9, "boot-a"));
  expect((await stream.next()).value).toMatchObject({ delivery: "catchup", cursor: 3, rewound: true });
  expect((await stream.next()).value).toEqual(baseline("library-a", 3, "boot-b"));
  await expect(stream.next()).rejects.toMatchObject({ status: 409 });
});
