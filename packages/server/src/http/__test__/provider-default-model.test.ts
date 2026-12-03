import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, updateSettings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { DaemonControlService } from "../../application/control/index.js";
import { createDefaultSettingsService } from "../../application/default-services/configuration/settings-service.js";
import { VykorHttpServer } from "../server.js";

it("validates managed default-model edits and rejects a stale window without overwriting saved settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-default-model-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  const load = () => loadSettings(undefined, { includeEnvironment: false });
  const settings = await updateSettings((current) => ({
    ...current, provider: "gateway", model: "current", effort: "", modelDisabled: false,
    customProviders: [{ id: "gateway", displayName: "Gateway", apiFormat: "openai", baseUrl: "https://gateway.example.invalid/v1",
      models: [{ id: "current", displayName: "Current" }, { id: "next", displayName: "Next" }] }],
  }), { includeEnvironment: false });
  const token = "default-model-management-fixture";
  let beforeCatalogRead: (() => Promise<void>) | undefined;
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token, settings, logger: () => {},
    services: {
      settings: createDefaultSettingsService({ current: settings, reload: load }),
      model: { list: async () => {
        await beforeCatalogRead?.();
        return [{ name: "gateway", displayName: "Gateway", models: [
          { id: "current", label: "Current", provider: "Gateway", providerName: "gateway", reasoningEfforts: ["low"] },
          { id: "next", label: "Next", provider: "Gateway", providerName: "gateway", reasoningEfforts: ["high"] },
        ] }];
      } },
    },
  });
  try {
    const { url } = await server.listen();
    const endpoint = "/providers/default-model";
    const request = (path: string, method: string, credential?: string, body?: object) => fetch(url + path, {
      method,
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const grant = await request("/session-access", "POST", token, {});
    const { token: ordinary } = await grant.json() as { token: string };
    expect((await request(endpoint, "GET")).status).toBe(401);
    expect((await request(endpoint, "PATCH", ordinary, {})).status).toBe(403);
    const initial = await request(endpoint, "GET", token);
    expect(initial.status).toBe(200);
    const snapshot = await initial.json() as { revision: string };
    expect(snapshot).toMatchObject({ provider: "gateway", model: "current", effort: null, disabled: false, models: expect.any(Array) });
    const patch = (body: object) => request(endpoint, "PATCH", token, body);
    expect((await patch({ expectedRevision: snapshot.revision, effort: "high" })).status).toBe(400);
    expect((await patch({ expectedRevision: snapshot.revision, provider: "gateway", model: "missing", effort: null })).status).toBe(400);

    const selected = await patch({ expectedRevision: snapshot.revision, provider: "gateway", model: "next", effort: "high" });
    expect(selected.status).toBe(200);
    const next = await selected.json() as { revision: string };
    expect(next).toMatchObject({ provider: "gateway", model: "next", effort: "high" });
    expect((await patch({ expectedRevision: snapshot.revision, effort: null })).status).toBe(409);
    expect(await load()).toMatchObject({ provider: "gateway", model: "next", effort: "high" });
    const cleared = await patch({ expectedRevision: next.revision, effort: null });
    expect(cleared.status).toBe(200);
    const clearedSnapshot = await cleared.json() as { revision: string };
    expect(clearedSnapshot).toMatchObject({ provider: "gateway", model: "next", effort: null });

    const baseUrl = "https://gateway.example.invalid/v1";
    await updateSettings((current) => ({ ...current, baseUrl }), { includeEnvironment: false });
    expect((await patch({ expectedRevision: clearedSnapshot.revision, provider: "gateway", model: "current", effort: null })).status).toBe(409);
    expect(await load()).toMatchObject({ model: "next", baseUrl });

    const latest = await (await request(endpoint, "GET", token)).json() as { revision: string };
    beforeCatalogRead = async () => {
      await updateSettings((current) => ({ ...current, customProviders: [] }), { includeEnvironment: false });
    };
    expect((await patch({ expectedRevision: latest.revision, provider: "gateway", model: "current", effort: null })).status).toBe(409);
    beforeCatalogRead = undefined;
    expect(await load()).toMatchObject({ model: "next", customProviders: [] });

    const invalidate = vi.spyOn(DaemonControlService.prototype, "invalidateRuntimes")
      .mockRejectedValueOnce(new Error("fixture cleanup failure"));
    try {
      const current = await (await request(endpoint, "GET", token)).json() as { revision: string };
      const saved = await patch({ expectedRevision: current.revision, effort: "high" });
      expect(saved.status).toBe(503);
      expect(await saved.json()).toMatchObject({ error: expect.stringContaining("默认模型已保存") });
      expect(await (await request(endpoint, "GET", token)).json()).toMatchObject({ model: "next", effort: "high" });
    } finally {
      invalidate.mockRestore();
    }
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
