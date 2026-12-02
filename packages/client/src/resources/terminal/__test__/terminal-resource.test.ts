import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it("uses the management credential for terminal output, input acknowledgements and events", async () => {
  const terminalId = "run/one";
  const calls: string[] = [];
  const client = new VykorClient({ baseUrl: "http://daemon.test", token: "management", fetch: async (url, init) => {
    const request = new Request(url, init);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
    });
    expect(request.headers.get("authorization")).toBe("Bearer management");
    calls.push(`${request.method} ${pathname}`);
    if (pathname.endsWith("/output")) {
      expect(Object.fromEntries(searchParams)).toEqual({ after: "0", maxChars: "200" });
      return Response.json({ snapshot: { terminalId, data: "output", sequence: 1, truncated: false } });
    }
    if (pathname.endsWith("/input")) {
      expect(await request.json()).toEqual({ data: "line\r" });
      return Response.json({ written: true });
    }
    return new Response(`event: data\ndata: ${JSON.stringify({ type: "data", terminalId, data: "new output", sequence: 2 })}\n\n`);
  } });
  await expect(client.terminal.read({ terminalId, after: 0, maxChars: 200 })).resolves.toMatchObject({ sequence: 1 });
  await expect(client.terminal.write({ terminalId, data: "line\r" })).resolves.toBeUndefined();
  const events = client.terminal.subscribeEvents()[Symbol.asyncIterator]();
  try {
    await expect(events.next()).resolves.toEqual({ done: false, value: { type: "data", terminalId, data: "new output", sequence: 2 } });
  } finally { await events.return?.(); }
  expect(calls).toEqual(["GET /terminals/run%2Fone/output", "POST /terminals/run%2Fone/input", "GET /terminals/stream"]);
});
