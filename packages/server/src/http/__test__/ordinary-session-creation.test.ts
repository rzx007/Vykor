import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER, stringifyCanonicalJson } from "@vykor/protocol";
import { hostedAgentFactory } from "../../../test-helpers/hosted-agent.js";
import { createDaemonAgentLoader } from "../../daemon/daemon-agent.js";
import { ordinaryWorktreePath } from "../../application/projects/ordinary-workspace.js";
import { VykorHttpServer } from "../server.js";

function requests(server: () => VykorHttpServer) {
  const call = (path: string, token: string, body: object) => server().app.request(path, {
    method: "POST", body: JSON.stringify(body), headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
    },
  });
  const grant = async (projectIds: string[]) => {
    const response = await call("/session-access", "instance", {
      projectIds, allowManagedOutsideProject: true, operations: ["create", "create.reconcile"],
    });
    expect(response.status).toBe(201);
    return (await response.json()).token as string;
  };
  return { call, grant };
}

it("allocates separate managed directories for concurrent projectless sessions and recovers each original", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-projectless-"));
  const outsideRoot = join(root, "managed-workspaces");
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
    outsideProjectWorkspaceRoot: outsideRoot, getSettingsForCwd: async () => ({ model: "test" }) as never, logger: () => {} });
  await server.listen();
  const { call, grant } = requests(() => server);
  try {
    const token = await grant([]);
    const inputs = Array.from({ length: 2 }, () => ({ id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId }));
    const responses = await Promise.all(inputs.map(input => call("/sessions", token, input)));
    expect(responses.map(response => response.status)).toEqual([201, 201]);
    for (const input of inputs) {
      const cwd = join(outsideRoot, input.id);
      expect(existsSync(cwd)).toBe(true);
      expect(server.store.sessions.get(input.id)).toMatchObject({ cwd, metadata: { desktop: { workspaceMode: "outside_project" } } });
      const result = await call(`/sessions/${input.id}/creation/reconcile`, token, input);
      expect(await result.json()).toMatchObject({ status: "created", session: { id: input.id, cwd } });
    }
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("persists an offered reasoning effort and independent session modes regardless of the workspace default", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-modes-"));
  let connected = true;
  const providers = [{ name: "provider", displayName: "Provider", models: [{
    id: "test", label: "Test", provider: "Provider", providerName: "provider", reasoningEfforts: ["high"],
  }] }];
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {},
    getSettingsForCwd: async () => ({ model: "test", provider: "provider", permission: { mode: "auto_review" } }) as never,
    services: { model: { list: options => options?.preferLocal || !connected ? [] : providers } },
  });
  await server.listen();
  const { call, grant } = requests(() => server);
  try {
    const project = await server.application.projects.inspect(root);
    const token = await grant([project.id]);
    const catalog = await server.app.request(`/session-sidebar/models?projectId=${project.id}`, {
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}` },
    });
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({ model: "test", models: [{ id: "test", provider: "provider" }] });
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId, projectId: project.id,
      model: "test", provider: "provider", effort: "high", permissionMode: "ask", workMode: "plan" };
    const elevated = { ...input, id: "ordinary-" + randomUUID(), permissionMode: "full_access" };
    expect((await call("/sessions", token, elevated)).status).toBe(201);
    expect(server.store.sessions.get(elevated.id)?.metadata.runtime).toMatchObject({ approvalMode: "full_access" });
    connected = false;
    const unavailable = await call("/sessions", token, input);
    connected = true;
    expect(unavailable.status).toBe(400);
    expect(await unavailable.json()).toMatchObject({ details: { field: "model", reason: "unavailable" } });
    expect(server.store.sessions.getOrdinaryCreation(input.id)).toBeUndefined();
    expect((await call("/sessions", token, { ...input, provider: "disconnected" })).status).toBe(400);
    expect((await call("/sessions", token, { ...input, effort: "unsupported" })).status).toBe(400);
    expect((await call("/sessions", token, input)).status).toBe(201);
    expect(server.store.sessions.get(input.id)?.metadata.runtime).toMatchObject({
      provider: "provider", effort: "high", approvalMode: "ask", workMode: "plan",
    });
    expect((await call("/sessions", token, { ...input, workMode: "execute" })).status).toBe(409);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("ignores a retired workspace plan default and retains a session's explicit plan mode on retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-plan-"));
  let permissionMode = "plan";
  const settings = async () => ({ model: "test", permission: { mode: permissionMode } }) as never;
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
    getSettingsForCwd: settings, logger: () => {} });
  await server.listen();
  const { call, grant } = requests(() => server);
  try {
    const project = await server.application.projects.inspect(root);
    const token = await grant([project.id]);
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId, projectId: project.id };
    const executing = await call("/sessions", token, { ...input, workMode: "execute" });
    expect(executing.status).toBe(201);
    expect(server.store.sessions.get(input.id)?.metadata.runtime).toMatchObject({ approvalMode: "ask", workMode: "execute" });

    const planned = { ...input, id: "ordinary-" + randomUUID(), workMode: "plan" };
    vi.spyOn(server.application.commands, "createSession").mockImplementationOnce(() => { throw new Error("Fixture interrupted commit"); });
    expect((await call("/sessions", token, planned)).status).toBe(409);
    permissionMode = "full_access";
    const response = await call("/sessions", token, planned);
    expect(response.status).toBe(201);
    const session = server.store.sessions.get(planned.id)!;
    const createAgent = vi.fn(async (_context: { options: Record<string, unknown> }) => ({ loadHistory: vi.fn(), close: vi.fn() }));
    const loader = createDaemonAgentLoader({ getSettingsForCwd: settings, createAgent: hostedAgentFactory(createAgent) })!;
    await loader({ session, history: [], parts: [] });
    expect(createAgent.mock.calls[0]![0].options).toMatchObject({ approvalMode: "ask", workMode: "plan", permissionMode: "plan" });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects an unfinished outside-project plan after the authorized workspace root changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-root-"));
  const previousRoot = join(root, "previous");
  const currentRoot = join(root, "current");
  let outsideRoot = previousRoot;
  const start = async () => {
    const instance = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
      outsideProjectWorkspaceRoot: outsideRoot, getSettingsForCwd: async () => ({ model: "test" }) as never, logger: () => {} });
    await instance.listen();
    return instance;
  };
  let server = await start();
  const { call, grant } = requests(() => server);
  try {
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId };
    vi.spyOn(server.application.commands, "createSession").mockImplementationOnce(() => { throw new Error("Fixture interrupted commit"); });
    expect((await call("/sessions", await grant([]), input)).status).toBe(409);
    await server.close();
    rmSync(join(previousRoot, input.id), { recursive: true });
    outsideRoot = currentRoot;
    server = await start();
    const token = await grant([]);
    expect((await call(`/sessions/${input.id}/creation/reconcile`, token, input)).status).toBe(409);
    expect((await call("/sessions", token, input)).status).toBe(409);
    expect(existsSync(join(previousRoot, input.id))).toBe(false);
    expect(existsSync(join(currentRoot, input.id))).toBe(false);
    expect(server.store.sessions.get(input.id)).toBeUndefined();
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a legacy unfinished plan pending when its original permission defaults cannot be verified", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-legacy-plan-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
    getSettingsForCwd: async () => ({ model: "test", permission: { mode: "full_access" } }) as never, logger: () => {} });
  await server.listen();
  const { call, grant } = requests(() => server);
  try {
    const project = await server.application.projects.inspect(root);
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId, projectId: project.id };
    const fingerprint = createHash("sha256").update(stringifyCanonicalJson({
      id: input.id, projectId: project.id, location: "current", model: null, provider: null,
    })).digest("hex");
    server.store.sessions.reserveOrdinaryCreation({ id: input.id, fingerprint, cwd: root, projectPath: root,
      settingsJson: JSON.stringify({ model: "test", environment: { kind: "native" } }) });
    const token = await grant([project.id]);
    for (const path of [`/sessions/${input.id}/creation/reconcile`, "/sessions"]) {
      const response = await call(path, token, input);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("permission defaults");
    }
    expect(server.store.sessions.get(input.id)).toBeUndefined();
    expect(server.store.sessions.getOrdinaryCreation(input.id)?.completed).toBe(false);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("resumes its branch-only Git failure after restart and refuses a pre-existing branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-branch-"));
  const projectPath = join(root, "project");
  const configDir = join(root, "config");
  vi.stubEnv("VYKOR_CONFIG_DIR", configDir);
  mkdirSync(projectPath);
  const git = (...args: string[]) => execFileSync("git", ["-C", projectPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const start = async () => {
    const instance = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance",
      getSettingsForCwd: async () => ({ model: "test" }) as never,
      services: { model: { list: () => [] } }, logger: () => {} });
    await instance.listen();
    return instance;
  };
  let server: VykorHttpServer | undefined;
  const { call, grant } = requests(() => server!);
  try {
    git("init");
    writeFileSync(join(projectPath, "fixture.txt"), "original contents");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
    const originalBase = git("rev-parse", "HEAD").trim();
    server = await start();
    const project = await server.application.projects.inspect(projectPath);
    const input = { id: "ordinary-" + randomUUID(), libraryID: server.store.libraryId, projectId: project.id, location: "worktree" };
    const cwd = ordinaryWorktreePath(projectPath, configDir, input.id);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "obstruction"), "temporary obstruction");
    expect((await call("/sessions", await grant([project.id]), input)).status).toBe(409);
    expect(git("rev-parse", `refs/heads/worktree-${input.id}`).trim()).toBe(originalBase);
    await server.close();
    rmSync(cwd, { recursive: true });
    writeFileSync(join(projectPath, "fixture.txt"), "later project contents");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "later commit");
    server = await start();
    const token = await grant([project.id]);
    expect(await (await call(`/sessions/${input.id}/creation/reconcile`, token, input)).json()).toEqual({ status: "preparing" });
    git("branch", "-f", `worktree-${input.id}`, "HEAD");
    expect((await call("/sessions", token, input)).status).toBe(409);
    expect(existsSync(cwd)).toBe(false);
    git("branch", "-f", `worktree-${input.id}`, originalBase);
    const response = await call("/sessions", token, input);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(readFileSync(join(cwd, "fixture.txt"), "utf8")).toBe("original contents");
    expect(server.store.sessions.get(input.id)!.metadata.desktop).toMatchObject({ worktree: { baseCommit: originalBase } });
    const conflicting = { ...input, id: "ordinary-" + randomUUID() };
    git("branch", `worktree-${conflicting.id}`);
    expect((await call("/sessions", token, conflicting)).status).toBe(409);
    expect(existsSync(ordinaryWorktreePath(projectPath, configDir, conflicting.id))).toBe(false);
  } finally {
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
