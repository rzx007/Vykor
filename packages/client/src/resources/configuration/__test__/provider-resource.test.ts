import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";
import { expect, it } from "vitest";

it("writes provider configuration through the authenticated daemon transport", async () => {
  const calls: Array<{ path: string; method: string; body: unknown; authorization: string | null }> = [];
  const { providers } = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "fixture-token",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      const body = request.body ? await request.json() : undefined;
      calls.push({ path, method: request.method, body, authorization: request.headers.get("authorization") });
      if (path === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      if (path.endsWith("/removal")) return Response.json({ provider: decodeURIComponent(path.split("/")[2]!) });
      return Response.json({ provider: { name: body.id ?? "catalog", displayName: body.displayName, custom: path.includes("/custom") } }, { status: request.method === "POST" ? 201 : 200 });
    },
  });
  const input = {
    id: "office-gateway",
    displayName: "Office Gateway",
    baseUrl: "https://gateway.example/v1",
    apiFormat: "openai" as const,
    apiKey: "fixture-key",
    models: [{ id: "team-model", displayName: "Team Model" }],
  };
  const updated = { ...input, displayName: "Office AI" };
  const headers = { "User-Agent": "{{userAgent}}" };
  const secretHeaders = { "X-Removed": null };
  const removal = { kind: "disconnect" as const, expectedRevision: "current", replacement: { provider: "office-gateway", model: "team-model" } };

  expect(calls).toEqual([]);
  await expect(providers.createCustomProvider(input)).resolves.toMatchObject({ name: input.id, custom: true });
  await expect(providers.updateCustomProvider({ provider: input.id, value: updated })).resolves.toMatchObject({ displayName: updated.displayName });
  await expect(providers.connectCatalogProvider({ provider: "remote/model", apiKey: "fixture-key" })).resolves.toBeDefined();
  await expect(providers.connectCatalogProvider({ provider: "remote/model", apiKey: "fixture-key", headers: { "X-Session": "{{sessionId}}" } })).resolves.toBeDefined();
  await expect(providers.updateCatalogProviderHeaders({ provider: "remote/model", headers, secretHeaders })).resolves.toBeDefined();
  await expect(providers.removeConnection({ provider: "remote/model", ...removal })).resolves.toEqual({ provider: "remote/model" });

  expect(calls[0]).toEqual({ path: "/capabilities", method: "GET", body: undefined, authorization: null });
  expect(calls.slice(1)).toEqual([
    { path: "/providers/custom", method: "POST", body: input },
    { path: "/providers/custom/office-gateway", method: "PATCH", body: updated },
    { path: "/providers/catalog/remote%2Fmodel/connect", method: "POST", body: { apiKey: "fixture-key" } },
    { path: "/providers/catalog/remote%2Fmodel/connect", method: "POST", body: { apiKey: "fixture-key", headers: { "X-Session": "{{sessionId}}" } } },
    { path: "/providers/catalog/remote%2Fmodel", method: "PATCH", body: { headers, secretHeaders } },
    { path: "/providers/remote%2Fmodel/removal", method: "POST", body: removal },
  ].map(call => ({ ...call, authorization: "Bearer fixture-token" })));
});

it("returns the daemon's removal errors unchanged", async () => {
  const replies = [
    new Response("404 Not Found", { status: 404 }),
    Response.json({ error: "Provider is missing" }, { status: 404 }),
  ];
  const { providers } = new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url) => new URL(String(url)).pathname === "/capabilities"
      ? Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} })
      : replies.shift()!,
  });

  const input = { provider: "missing", kind: "remove" as const, expectedRevision: "current" };
  await expect(providers.removeConnection(input)).rejects.toMatchObject({ status: 404 });
  await expect(providers.removeConnection(input)).rejects.toThrow("Provider is missing");
});

it("uses the public runtime for model reads and an explicit query for provider refresh", async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const models = [{ name: "test", displayName: "Test", models: [] }];
  const { runtime, providers } = new VykorClient({ baseUrl: "http://daemon.test", fetch: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
    expect(init?.signal).toBe(signal);
    calls.push(url.pathname + url.search);
    return Response.json({ providers: models });
  } });

  await expect(runtime.listModels({ signal })).resolves.toEqual(models);
  await expect(providers.refreshModels({ signal })).resolves.toEqual(models);
  expect(calls).toEqual(["/models", "/models?refresh=true"]);
});

it("uses the authenticated provider verification endpoints with cancellation", async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const input = { provider: "remote/gateway", model: "test-model" };
  const verified = { [input.provider]: { model: input.model, checkedAt: 100 } };
  const result = { status: "verified", detail: "Verified by daemon", checkedAt: 100 };
  const { providers } = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "fixture-token",
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      if (path === "/capabilities") return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} });
      expect(init?.signal).toBe(signal);
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      calls.push(`${request.method} ${path}`);
      if (request.method === "GET") return Response.json({ verified });
      expect(await request.json()).toEqual(input);
      return Response.json(result);
    },
  });

  await expect(providers.testConnection(input, { signal })).resolves.toEqual(result);
  await expect(providers.listVerifiedConnections({ signal })).resolves.toEqual(verified);
  expect(calls).toEqual(["POST /providers/connection-test", "GET /providers/connection-test"]);
});
