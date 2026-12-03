import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { McpRuntimeConnectionCoordinator } from "../../application/mcp/mcp-runtime-connection-coordinator.js";
import { VykorHttpServer } from "../server.js";

it("manages persisted MCP configuration through a native management connection", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-mcp-configuration-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", root);
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  const token = "mcp-management-fixture";
  const origin = "http://localhost:3000";
  const settings = await loadSettings(undefined, { includeEnvironment: false });
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token, allowedOrigins: [origin], settings, logger: () => {} });
  const tokenless = new VykorHttpServer({ storePath: join(root, "tokenless.db"), settings, logger: () => {} });
  const reconcile = vi.spyOn(McpRuntimeConnectionCoordinator.prototype, "reconcileGlobal");
  try {
    const { url } = await server.listen();
    const { url: tokenlessUrl } = await tokenless.listen();
    const endpoint = "/mcp/configuration";
    const call = (path: string, request: RequestInit = {}) => fetch(`${url}${path}`, {
      ...request,
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
        ...(request.body ? { "content-type": "application/json" } : {}), ...request.headers },
    });
    const grant = await call("/session-access", { method: "POST", body: "{}" });
    const { token: ordinary } = await grant.json() as { token: string };
    expect((await call(`${endpoint}/export`, { headers: { authorization: `Bearer ${ordinary}` } })).status).toBe(403);
    expect((await call(`${endpoint}/export`, { headers: { origin } })).status).toBe(403);
    expect((await call(`${endpoint}/export`, { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(403);
    expect((await fetch(`${tokenlessUrl}${endpoint}`, { headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) } })).status).toBe(401);

    const config = { type: "http", url: "https://example.invalid/rpc?key=fixture-query", headers: { Authorization: "Bearer fixture-secret" } };
    const name = "fixture server";
    const detail = `${endpoint}/servers/${encodeURIComponent(name)}`;
    const add = { method: "POST", body: JSON.stringify({ name, config }) };
    const created = await call(`${endpoint}/servers`, add);
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(await created.json()).toMatchObject({ persisted: true, credentialRemoved: false, runtimeFailures: [] });
    expect(reconcile).toHaveBeenCalledWith(name);
    const duplicate = await call(`${endpoint}/servers`, add);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: "mcp-name-conflict" });

    const listing = await call(endpoint);
    expect(listing.headers.get("cache-control")).toBe("no-store");
    const listText = await listing.text();
    expect(JSON.parse(listText)).toMatchObject({ servers: [{ name, enabled: true, summary: "https://example.invalid/rpc" }] });
    expect(listText).not.toMatch(/fixture-query|fixture-secret/);
    const exported = await call(`${endpoint}/export`);
    expect(exported.headers.get("cache-control")).toBe("no-store");
    expect(await exported.json()).toEqual({ mcpServers: { [name]: config } });
    expect(await (await call(detail)).json()).toEqual({ config });

    const next = { type: "http", url: "https://example.invalid/updated" };
    const patch = (expectedConfig: object) => call(detail, { method: "PATCH", body: JSON.stringify({ config: next, expectedConfig }) });
    const conflict = await patch(next);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "mcp-config-conflict" });
    expect(await (await patch(config)).json()).toMatchObject({ persisted: true });
    const invalid = await call(`${detail}/enabled`, { method: "PUT", body: '{"enabled":"false"}' });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "mcp-invalid-config", field: "enabled" });
    expect(await (await call(`${detail}/enabled`, { method: "PUT", body: '{"enabled":false}' })).json()).toMatchObject({ persisted: true });
    expect((await loadSettings()).mcpServers?.[name]).toEqual({ ...next, enabled: false });
    expect(await (await call(detail, { method: "DELETE" })).json()).toMatchObject({ persisted: true });
    const missing = await call(detail);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "mcp-not-found" });
  } finally {
    reconcile.mockRestore();
    await Promise.all([server.close(), tokenless.close()]);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
