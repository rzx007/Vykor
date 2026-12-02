import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it("reads the original workspace and passes the selected memory revision on edits", async () => {
  const cwd = "/daemon workspace";
  const signal = new AbortController().signal;
  const requests: unknown[] = [];
  const entry = { id: "note/1", content: "Remember this" };
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "manager",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const { pathname, search } = new URL(request.url);
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      }
      expect(init?.signal).toBe(signal);
      expect(request.headers.get("authorization")).toBe("Bearer manager");
      requests.push([request.method, pathname + search, request.body ? await request.json() : undefined]);
      return Response.json({ directory: "/daemon memory", entries: [entry], entry, deleted: true });
    },
  });

  await expect(client.knowledge.listMemory({ cwd, signal })).resolves.toMatchObject({ entries: [entry] });
  await expect(client.knowledge.updateMemory({ cwd, id: entry.id, content: entry.content, expectedRevision: "revision-1" }, { signal }))
    .resolves.toEqual(entry);
  await expect(client.knowledge.removeMemory(entry.id, { cwd, expectedRevision: "revision-2", signal })).resolves.toBeUndefined();
  expect(requests).toEqual([
    ["GET", "/memory?cwd=%2Fdaemon+workspace", undefined],
    ["PATCH", "/memory/note%2F1", { cwd, content: entry.content, expectedRevision: "revision-1" }],
    ["DELETE", "/memory/note%2F1?cwd=%2Fdaemon+workspace&expectedRevision=revision-2", undefined],
  ]);
});
