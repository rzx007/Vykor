import { expect, it } from "vitest";
import { VykorClient } from "../../../index.js";
import { CURRENT_PROTOCOL_VERSION, SESSION_ACCESS_FEATURE } from "@vykor/protocol";

const methods = ["createTemporary", "forkSideChat", "temporaryStatus", "destroyTemporary"] as const;

it.each(methods)("%s carries the captured client identity and preserves the original IDs", async method => {
  const requests: { url: URL; body?: Record<string, unknown> }[] = [];
  const client = new VykorClient({ baseUrl: "http://localhost:9000", token: "vks1_" + "a".repeat(64),
    fetch: async (url, options) => {
      const target = new URL(String(url));
      if (target.pathname === "/capabilities") return Response.json({
        serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION },
        features: { auxiliarySessions: 2, ordinarySessionPrompt: 1, [SESSION_ACCESS_FEATURE]: 2 },
      });
      if (target.pathname === "/session-sidebar/library") return Response.json({ id: "library" });
      if (target.pathname === "/session-sidebar/write-access") return Response.json({ libraryID: "library", clientID: "original-owner", operations: [] });
      requests.push({ url: target, body: options?.body ? JSON.parse(String(options.body)) : undefined });
      return Response.json({ status: "created" });
    },
  });
  const input = { sessionID: "temporary-original", libraryID: "library", clientID: "original-owner",
    parentSessionID: "parent", projectId: "project" };
  await client.session[method](input);
  expect(requests).toHaveLength(1);
  if (method === "temporaryStatus") {
    expect(requests[0]!.url.searchParams.get("clientID")).toBe(input.clientID);
    expect(requests[0]!.url.searchParams.get("libraryID")).toBe(input.libraryID);
  } else expect(requests[0]!.body).toMatchObject({ clientID: input.clientID, libraryID: input.libraryID });
});

it.each(methods)("%s rejects old Desktop-only auxiliary support without sending a mutation", async method => {
  let ordinaryRequests = 0;
  const client = new VykorClient({ baseUrl: "http://localhost:9000", token: "vks1_" + "a".repeat(64),
    fetch: async (url) => {
      if (new URL(String(url)).pathname === "/capabilities") return Response.json({
        serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { auxiliarySessions: 1 },
      });
      ordinaryRequests++;
      return Response.json({ status: "created" });
    },
  });
  await expect(client.session[method]({ sessionID: "temporary-original", libraryID: "library",
    clientID: "original-owner", parentSessionID: "parent", projectId: "project" })).rejects.toMatchObject({ status: 426 });
  expect(ordinaryRequests).toBe(0);
});
