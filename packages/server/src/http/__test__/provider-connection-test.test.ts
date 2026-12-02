import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialStorage } from "@vykor/auth";
import type { Settings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { createDefaultProviderService } from "../../application/default-services/models/provider-service.js";
import { VykorHttpServer } from "../server.js";

it("checks the daemon's saved connection, limits access and expires verification when the credential changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-connection-check-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  vi.stubEnv("OPENAI_API_KEY", "fixture-other-provider-key");
  const fetchLocal = globalThis.fetch;
  const anthropicProbe = vi.fn(() => new Response("unexpected outbound probe", { status: 401 }));
  const aiHubMixProbe = vi.fn((_authorization: string | null) => Response.json({ data: [{ id: "gateway-model" }] }));
  const openAIProbe = vi.fn((_authorization: string | null) => Response.json({ data: [{ id: "openai-model" }] }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const destination = new URL(input instanceof Request ? input.url : input);
    if (destination.hostname === "api.anthropic.com") return anthropicProbe();
    if (destination.hostname === "aihubmix.com") return aiHubMixProbe(new Headers(init?.headers).get("authorization"));
    if (destination.hostname === "api.openai.com") return openAIProbe(new Headers(init?.headers).get("authorization"));
    return fetchLocal(input, init);
  });
  const upstreamCalls: Array<{ path?: string; authorization?: string; secretHeader?: string | string[] }> = [];
  const upstream = createServer(async (request, response) => {
    upstreamCalls.push({ path: request.url, authorization: request.headers.authorization, secretHeader: request.headers["x-test-secret"] });
    if (holdProbe) await holdProbe();
    if (request.headers.authorization !== "Bearer fixture-original-key") {
      response.writeHead(401).end("upstream private diagnostic");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "chat" }] }));
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const token = "native-fixture-token";
  let holdProbe: (() => Promise<void>) | undefined;
  const customProvider = { id: "gateway", displayName: "Gateway", baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiFormat: "openai" as const, models: [{ id: "chat", displayName: "Chat" }] };
  const settings: Settings = {
    provider: "anthropic", apiKey: process.env.OPENAI_API_KEY,
    model: "chat", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" },
    agentEnvironment: { kind: "native" }, sandbox: { enabled: false },
    customProviders: [{ ...customProvider, secretHeaderNames: ["x-test-secret"] }],
  };
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token, settings, logger: () => {},
    services: {
      auth: { status: () => ({ codex: { configured: true, state: "configured", source: "fixture-source", detail: "fixture-private", profileLabel: "fixture-profile" }, storedProviders: [], envProviders: [] }),
        async login() { return { message: "unused" }; }, async logout() { return { message: "unused" }; } },
      settings: { get: () => ({ ...settings, customProviders: [{ ...customProvider,
        secretHeaderNames: ["x-test-secret"], headers: { "X-Test-Secret": "fixture-private-header", "x-public": "fixture-visible" },
      }] }), patch: () => ({ settings: {} }) },
      provider: createDefaultProviderService({ current: settings }),
      model: { list: () => [
        { name: "gateway", displayName: "Gateway", models: [{ id: "chat", label: "Chat", provider: "Gateway", providerName: "gateway" }] },
        { name: "anthropic", displayName: "Anthropic", models: [{ id: "claude", label: "Claude", provider: "Anthropic", providerName: "anthropic" }] },
        { name: "aihubmix", displayName: "AiHubMix", models: [{ id: "gateway-model", label: "Gateway model", provider: "AiHubMix", providerName: "aihubmix" }] },
        { name: "openai", displayName: "OpenAI", models: [{ id: "openai-model", label: "OpenAI model", provider: "OpenAI", providerName: "openai" }] },
      ] },
    },
  });
  try {
    const store = new CredentialStorage();
    await store.updateCredentials("gateway", { api_key: "fixture-original-key", "header:x-test-secret": "fixture-stored-header" });
    const { url } = await server.listen();
    const call = (path: string, credential?: string, body?: object, method = body ? "POST" : "GET") => fetch(url + path, {
      method,
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const configuration = await call("/providers/configuration", token);
    expect(configuration.status).toBe(200);
    expect(await configuration.json()).toEqual({
      provider: "anthropic", model: "chat", modelDisabled: false,
      customProviders: [{ id: "gateway", baseUrl: customProvider.baseUrl,
        headers: { "x-public": "fixture-visible" }, secretHeaderNames: ["x-test-secret"], models: [{ id: "chat" }] }],
    });
    expect(await (await call("/auth/provider-connections", token)).json()).toEqual({
      codex: { configured: true, profileLabel: "fixture-profile" }, storedProviders: [], envProviders: [],
    });
    const grant = await call("/session-access", token, {});
    expect(grant.status).toBe(201);
    const { token: ordinary } = await grant.json() as { token: string };
    const endpoint = "/providers/connection-test";
    const input = { provider: "gateway", model: "chat" };
    expect((await call(endpoint, undefined, input)).status).toBe(401);
    expect((await call(endpoint, ordinary, input)).status).toBe(403);
    expect((await call(endpoint, ordinary)).status).toBe(403);
    expect((await call(endpoint, token, { ...input, model: "missing" })).status).toBe(400);
    expect(upstreamCalls).toHaveLength(0);
    const noKey = await call(endpoint, token, { provider: "anthropic", model: "claude" });
    expect(await noKey.json()).toMatchObject({ status: "failed", category: "authentication" });
    expect(anthropicProbe).not.toHaveBeenCalled();
    const sharedEnvOnly = await call(endpoint, token, { provider: "aihubmix", model: "gateway-model" });
    expect(aiHubMixProbe).not.toHaveBeenCalled();
    expect(await sharedEnvOnly.json()).toMatchObject({ status: "failed", category: "authentication" });

    const tested = await call(endpoint, token, { ...input,
      apiKey: "fixture-unsaved-key", baseUrl: `${customProvider.baseUrl}/different`, headers: { "x-test-secret": "fixture-unsaved-header" } });
    expect(tested.status).toBe(200);
    expect(tested.headers.get("cache-control")).toBe("no-store");
    const receipt = await tested.json() as { status: string; checkedAt: number };
    expect(receipt).toMatchObject({ status: "verified", checkedAt: expect.any(Number) });
    expect(upstreamCalls).toEqual([{ path: "/v1/models", authorization: "Bearer fixture-original-key", secretHeader: "fixture-stored-header" }]);
    const summary = await call(endpoint, token);
    expect(summary.headers.get("cache-control")).toBe("no-store");
    expect(await summary.json()).toEqual({ verified: { gateway: { model: "chat", checkedAt: receipt.checkedAt } } });

    const requestStarted = Promise.withResolvers<void>();
    const upstreamReleased = Promise.withResolvers<void>();
    holdProbe = () => {
      requestStarted.resolve();
      return upstreamReleased.promise;
    };
    const pending = call(endpoint, token, input);
    try {
      await requestStarted.promise;
      const updated = "/providers/custom/gateway";
      expect((await call(updated, token, { ...customProvider, baseUrl: `${customProvider.baseUrl}/changed` }, "PATCH")).status).toBe(200);
      expect((await call(updated, token, customProvider, "PATCH")).status).toBe(200);
      expect(await (await call(endpoint, token)).json()).toEqual({ verified: {} });
    } finally {
      holdProbe = undefined;
      upstreamReleased.resolve();
    }
    expect(await (await pending).json()).toMatchObject({ status: "failed", detail: expect.stringContaining("配置已变化") });
    expect(await (await call(endpoint, token, input)).json()).toMatchObject({ status: "verified" });

    await new CredentialStorage().updateCredentials("gateway", { api_key: "fixture-rotated-key" });
    expect(await (await call(endpoint, token)).json()).toEqual({ verified: {} });
    const rejected = await (await call(endpoint, token, input)).text();
    expect(JSON.parse(rejected)).toMatchObject({ status: "failed", category: "authentication" });
    expect(rejected).not.toMatch(/fixture-|private diagnostic|fingerprint/);

    await store.updateCredentials("aihubmix", { api_key: "fixture-gateway-key" });
    const savedGateway = await call(endpoint, token, { provider: "aihubmix", model: "gateway-model" });
    expect(await savedGateway.json()).toMatchObject({ status: "verified" });
    expect(aiHubMixProbe).toHaveBeenCalledExactlyOnceWith("Bearer fixture-gateway-key");
    const openAI = await call(endpoint, token, { provider: "openai", model: "openai-model" });
    expect(await openAI.json()).toMatchObject({ status: "verified" });
    expect(openAIProbe).toHaveBeenCalledExactlyOnceWith("Bearer fixture-other-provider-key");
  } finally {
    await server.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
