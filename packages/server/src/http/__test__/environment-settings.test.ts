import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { saveProjectSettings, updateSettings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";

import { startVykorDaemon } from "../../daemon/default-daemon.js";

it("uses the daemon project and active default for environment and permission settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-environment-settings-"));
  const cwd = join(root, "daemon-project");
  const desktopOnly = join(root, "desktop-project");
  const token = "management-fixture";
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined;
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  vi.stubEnv("VYKOR_AGENT_ENVIRONMENT", undefined);
  try {
    await mkdir(cwd);
    const original = { kind: "native", env: { FROM_DAEMON: "startup" } } as const;
    await updateSettings(current => ({ ...current, agentEnvironment: original, sandbox: { enabled: false } }), { includeEnvironment: false });
    await saveProjectSettings({
      agentEnvironment: { kind: "native", env: { PROJECT: "old" } },
      permission: { mode: "default", deniedTools: ["WebSearch"] },
    }, cwd);
    daemon = await startVykorDaemon({ token, storePath: join(root, "store.db"), logger: () => {}, deferBackgroundActivation: true });
    const call = (path: string, method = "GET", body?: object) => fetch(`${daemon!.listen.url}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const scope = `?cwd=${encodeURIComponent(cwd)}`;
    const runtime = "/settings/runtime-environment";
    const originalProject = { kind: "native", env: { PROJECT: "old" } };
    const project = { kind: "native", env: { PROJECT: "new" } };
    expect(await (await call(runtime + scope)).json()).toMatchObject({
      projectConfig: originalProject, activeDefault: original, effective: { env: { FROM_DAEMON: "startup", PROJECT: "old" } },
    });
    const save = await call(runtime, "PATCH", { cwd, config: project, expected: originalProject });
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({ projectConfig: project, effective: { env: { FROM_DAEMON: "startup", PROJECT: "new" } } });
    expect((await call(runtime, "PATCH", { cwd, config: project, expected: originalProject })).status).toBe(409);
    expect(await (await call(runtime, "PATCH", { config: { kind: "native", env: { FROM_DAEMON: "after-restart" } }, expected: original })).json())
      .toMatchObject({ activeDefault: original, userConfig: { env: { FROM_DAEMON: "after-restart" } }, restartRequired: true });
    expect((await call(runtime + `/check`, "POST", { cwd: desktopOnly, config: project })).status).toBe(400);

    const permissions = "/settings/permissions";
    expect(await (await call(permissions + scope)).json()).toMatchObject({ permission: { deniedTools: ["WebSearch"] }, environment: "native" });
    expect(await (await call(`${permissions}/check`, "POST", { cwd, toolName: "Read", path: "source.ts", permission: { mode: "ask" } })).json())
      .toMatchObject({ action: "allow" });
    expect(await (await call(`${permissions}/check`, "POST", { cwd, toolName: "Shell", command: "git status", permission: { mode: "auto_review", deniedCommands: ["git status"] } })).json())
      .toMatchObject({ action: "deny" });
    expect((await call(`${permissions}/check`, "POST", { cwd: desktopOnly, toolName: "Read", permission: { mode: "ask" } })).status).toBe(400);
    const { sandbox, permission } = await (await call(permissions)).json() as { sandbox: { enabled: boolean }; permission: { mode: string } };
    expect((await call("/settings", "PATCH", { permission: { mode: "ask", deniedTools: [""] }, expectedPermission: permission })).status).toBe(400);
    expect((await call("/settings", "PATCH", { permission: { mode: "full_access" }, expectedPermission: { ...permission, deniedTools: ["Shell"] } })).status).toBe(409);
    const rejected = await call("/settings", "PATCH", {
      sandbox: { ...sandbox, enabled: true, srt: { runtimeCommand: "missing-vykor-test-sandbox-command" } }, expectedSandbox: sandbox,
    });
    expect(rejected.status).toBe(400);
    expect(await (await call(permissions)).json()).toMatchObject({ sandbox: { enabled: false } });
    const narrow = "/settings/preferences";
    const preferences = await (await call(narrow)).json();
    expect(preferences).toMatchObject({ maxTurns: expect.any(Number), autoReview: { mode: expect.any(String) } });
    expect(preferences).not.toHaveProperty("sandbox");
    expect(preferences).not.toHaveProperty("agentEnvironment");
    expect((await call(narrow, "PATCH", { showReasoning: true, provider: "custom" })).status).toBe(400);
    expect((await call(narrow, "PATCH", { maxTurns: 3 })).status).toBe(400);
    const changed = await call(narrow, "PATCH", { maxTurns: 3, expectedMaxTurns: preferences.maxTurns });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ maxTurns: 3 });
    expect((await call(narrow, "PATCH", { maxTurns: 4, expectedMaxTurns: preferences.maxTurns })).status).toBe(409);

    const session = daemon.server.application.commands.createSession({ cwd, model: "fixture" });
    const broker = daemon.server.application.permissions;
    const pending = broker.ask({ sessionId: session.id, toolName: "Write", input: { path: "private-fixture.txt" } });
    const request = broker.listRequests({ sessionId: session.id, status: "pending" })[0]!;
    broker.reply({ requestId: request.id, status: "approved", decision: "session" });
    await pending;
    const summaries = "/permissions/approvals/summary";
    expect(await (await call(summaries)).json()).toEqual({ approvals: [{
      id: request.id, sessionId: session.id, toolName: "Write", updatedAt: expect.any(Number),
    }] });
    const revoked = await call(`/permissions/approvals/${request.id}/revoke`, "POST");
    expect(await revoked.json()).toEqual({ revoked: true });
    expect(await (await call(summaries)).json()).toEqual({ approvals: [] });
  } finally {
    await daemon?.server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
