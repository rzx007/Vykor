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

it("signals each real stream connection so callers can recover output without replaying input", async () => {
  let streams = 0;
  let writes = 0;
  const client = new VykorClient({ baseUrl: "http://daemon.test", token: "management", fetch: async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
    });
    if (pathname.endsWith("/input")) {
      writes++;
      return Response.json({ written: true });
    }
    if (pathname.endsWith("/output")) return Response.json({
      snapshot: { terminalId: "t", data: "missed output", sequence: 2, truncated: false },
    });
    streams++;
    const sequence = streams === 1 ? 1 : 3;
    return new Response(`data: ${JSON.stringify({ type: "data", terminalId: "t", data: "live", sequence })}\n\n`);
  } });
  await client.terminal.write({ terminalId: "t", data: "run once\r" });
  const reads = [] as Array<ReturnType<typeof client.terminal.read>>;
  const events = client.terminal.subscribeEvents({
    onConnected() {
      if (streams === 2) reads.push(client.terminal.read({ terminalId: "t", after: 1 }));
    },
  })[Symbol.asyncIterator]();
  try {
    expect(await events.next()).toMatchObject({ value: { sequence: 1 } });
    expect(await events.next()).toMatchObject({ value: { sequence: 3 } });
    expect(await Promise.all(reads)).toMatchObject([{ data: "missed output", sequence: 2 }]);
    expect(writes).toBe(1);
  } finally {
    await events.return?.();
  }
});
