import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialStorage } from "@vykor/auth";
import { loadSettings, updateSettings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { DaemonControlService } from "../../application/control/index.js";
import { createDefaultAuthService } from "../../application/default-services/configuration/auth-service.js";
import { createDefaultSettingsService } from "../../application/default-services/configuration/settings-service.js";
import { createDefaultProviderService } from "../../application/default-services/models/provider-service.js";
import { VykorHttpServer } from "../server.js";

it("moves or disables the default only as part of a managed provider removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-provider-removal-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  const load = () => loadSettings(undefined, { includeEnvironment: false });
  const gateway = { id: "gateway", displayName: "Gateway", apiFormat: "openai" as const,
    baseUrl: "https://gateway.example.invalid/v1", models: [{ id: "original", displayName: "Original" }] };
  const settings = await updateSettings((current) => ({ ...current, provider: "auto",
    model: "original", modelDisabled: false, effort: "high", customProviders: [gateway] }), { includeEnvironment: false });
  const ref = { current: settings, reload: load };
  const token = "provider-removal-fixture";
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token, settings, logger: () => {},
    services: {
      settings: createDefaultSettingsService(ref),
      provider: createDefaultProviderService(ref),
      auth: createDefaultAuthService(),
      model: { list: () => [
        { name: "gateway", displayName: "Gateway", models: [{ id: "original", label: "Original", provider: "Gateway", providerName: "gateway" }] },
        { name: "openai", displayName: "OpenAI", models: [
          { id: "replacement", label: "Replacement", provider: "OpenAI", providerName: "openai" },
          { id: "original", label: "Original", provider: "OpenAI", providerName: "openai" },
        ] },
      ] },
    },
  });
  try {
    const credentials = new CredentialStorage();
    await credentials.storeApiKey("openai", "fixture-openai");
    await credentials.updateCredentials("gateway", { api_key: "fixture-key", "header:x-test": "fixture-header" });
    const { url } = await server.listen();
    const call = (path: string, body?: object, credential = token) => fetch(url + path, {
      method: body ? "POST" : "GET",
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${credential}`,
        ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const endpoint = "/providers/gateway/removal";
    const { token: ordinary } = await (await call("/session-access", {})).json() as { token: string };
    expect((await call(endpoint, {}, ordinary)).status).toBe(403);
    const readDefaults = async () => await (await call("/providers/default-model")).json() as { revision: string };
    const before = await readDefaults();
    expect(before).toMatchObject({ provider: "gateway", model: "original" });
    expect(await (await call("/auth")).json()).toMatchObject({ auth: { storedProviders: ["openai", "gateway"] } });
    const replacement = { provider: "openai", model: "replacement" };
    await credentials.storeApiKey("gateway", "fixture-rotated");
    expect((await call(endpoint, { kind: "remove", expectedRevision: before.revision, replacement })).status).toBe(409);
    expect(await new CredentialStorage().loadApiKey("gateway")).toBe("fixture-rotated");
    let input = { kind: "remove", expectedRevision: (await readDefaults()).revision };
    expect((await call(endpoint, { ...input, expectedRevision: "stale", replacement })).status).toBe(409);
    expect((await call(endpoint, input)).status).toBe(409);
    expect((await call(endpoint, { ...input, replacement: { ...replacement, model: "missing" } })).status).toBe(400);
    expect((await call(endpoint, { ...input, kind: "disconnect", replacement })).status).toBe(400);
    expect(await load()).toMatchObject({ model: "original", customProviders: [gateway] });

    const close = vi.spyOn(DaemonControlService.prototype, "closeAllRuntimes").mockRejectedValueOnce(new Error("fixture runtime failure"));
    try {
      expect((await call(endpoint, { ...input, replacement })).status).toBe(503);
      expect(await load()).toMatchObject({ model: "original", customProviders: [gateway] });
      expect(await new CredentialStorage().loadApiKey("gateway")).toBe("fixture-rotated");
    } finally {
      close.mockRestore();
    }

    const clearProvider = CredentialStorage.prototype.clearProviderCredentials;
    const rotate = vi.spyOn(CredentialStorage.prototype, "clearProviderCredentials").mockImplementationOnce(async function (this: CredentialStorage, provider, expectedRevision) {
      await new CredentialStorage().storeApiKey(provider, "fixture-concurrent-rotation");
      return clearProvider.call(this, provider, expectedRevision);
    });
    try {
      expect((await call(endpoint, { ...input, replacement })).status).toBe(409);
      expect(await load()).toMatchObject({ model: "original", customProviders: [gateway] });
      expect(await new CredentialStorage().loadApiKey("gateway")).toBe("fixture-concurrent-rotation");
    } finally {
      rotate.mockRestore();
    }
    input = { ...input, expectedRevision: (await readDefaults()).revision };

    const clear = vi.spyOn(CredentialStorage.prototype, "clearProviderCredentials").mockRejectedValueOnce(new Error("fixture secret failure"));
    try {
      expect((await call(endpoint, { ...input, replacement })).status).toBe(503);
      expect(await load()).toMatchObject({ model: "original", modelDisabled: false, customProviders: [gateway] });
      expect(await new CredentialStorage().loadCredential("gateway", "header:x-test")).toBe("fixture-header");
    } finally {
      clear.mockRestore();
    }

    const removed = await call(endpoint, { ...input, replacement });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ provider: "gateway" });
    expect(await load()).toMatchObject({ ...replacement, effort: "", modelDisabled: false, customProviders: [] });
    expect(await new CredentialStorage().loadCredential("gateway", "header:x-test")).toBeUndefined();
    expect(await (await call("/auth")).json()).toMatchObject({ auth: { storedProviders: ["openai"] } });

    const next = await readDefaults();
    const disconnected = await call("/providers/openai/removal", {
      kind: "disconnect", expectedRevision: next.revision, disableDefault: true,
    });
    expect(disconnected.status).toBe(200);
    expect(await load()).toMatchObject({ modelDisabled: true });
    expect(await (await call("/auth")).json()).toMatchObject({ auth: { storedProviders: [] } });

    const catalog = { ...gateway, id: "catalog-gateway", source: "models.dev" as const };
    await updateSettings((current) => ({ ...current, customProviders: [catalog] }), { includeEnvironment: false });
    await credentials.storeApiKey(catalog.id, "fixture-catalog");
    const catalogInput = { expectedRevision: (await readDefaults()).revision };
    const catalogEndpoint = `/providers/${catalog.id}/removal`;
    expect((await call(catalogEndpoint, { ...catalogInput, kind: "remove" })).status).toBe(400);
    expect((await call(catalogEndpoint, { ...catalogInput, kind: "disconnect" })).status).toBe(200);
    expect(await load()).toMatchObject({ modelDisabled: true, customProviders: [] });
    expect(await new CredentialStorage().loadApiKey(catalog.id)).toBeUndefined();
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
