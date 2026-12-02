import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it } from "vitest";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

const exec = promisify(execFile);
const wslDistribution = process.platform === "win32" ? process.env.VYKOR_TEST_WSL_DISTRIBUTION : undefined;

it("reads and saves Git identity for an authorized registered project through the Desktop credential", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vykor-project-git-settings-"));
  const cwd = join(directory, "project");
  const other = join(directory, "other");
  const origin = "vykor-desktop://app";
  const server = new VykorHttpServer({ storePath: join(directory, "sessions.db"), token: "instance", logger: () => {} });
  let closeDocument: (() => Promise<void>) | undefined;
  try {
    const { url } = await server.listen();
    await mkdir(cwd); await mkdir(other);
    await exec("git", ["init"], { cwd });
    await exec("git", ["config", "--local", "user.name", "Original"], { cwd });
    await exec("git", ["config", "--local", "user.email", "original@example.com"], { cwd });
    const project = await server.application.projects.inspect(cwd);
    const unrelated = await server.application.projects.inspect(other);
    const grant = await openDesktopDocument(url, "instance", origin, [project.id]);
    closeDocument = grant.close;
    const apiHeaders = { authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) };
    const request = (path: string, method: string, body?: object) => fetch(url + path, {
      method, body: body && JSON.stringify(body),
      headers: { ...apiHeaders, ...grant.headers, ...(body ? { "content-type": "application/json" } : {}) },
    });
    const read = (projectId: string) => request(`/projects/git/settings?environment=native&projectId=${projectId}`, "GET");
    expect((await fetch(`${url}/projects/git/settings?environment=native&projectId=${project.id}`, { headers: apiHeaders })).status).toBe(403);
    expect((await read(unrelated.id)).status).toBe(403);
    const settings = await read(project.id);
    expect(settings.status).toBe(200);
    const before = await settings.json();
    expect(before).toMatchObject({ target: expect.any(String), repository: true, projectIdentity: {
      configuredName: "Original", configuredEmail: "original@example.com",
    } });
    const input = { environment: "native", projectId: project.id, target: before.target, scope: "project",
      expectedName: "Original", expectedEmail: "original@example.com", name: "Changed", email: "changed@example.com" };
    const save = (body: object) => request("/projects/git/identity", "PATCH", body);
    expect((await save({ ...input, target: "different-directory" })).status).toBe(409);
    const saved = await save(input);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ projectIdentity: { configuredName: "Changed", configuredEmail: "changed@example.com" } });
    expect((await save(input)).status).toBe(409);
    await closeDocument();
    closeDocument = undefined;
    await expect.poll(async () => (await save(input)).status).toBe(401);
  } finally {
    await closeDocument?.();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(!wslDistribution)("uses the selected WSL Git and its original global and project config paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vykor-wsl-git-settings-"));
  const cwd = join(directory, "project");
  const runWsl = async (...args: string[]) => (await exec("wsl.exe", ["-d", wslDistribution!, "--exec", ...args])).stdout.trim();
  let server: VykorHttpServer | undefined;
  let closeDocument: (() => Promise<void>) | undefined;
  try {
    await mkdir(cwd);
    const wslPath = await runWsl("wslpath", "-a", cwd);
    const globalConfig = await runWsl("wslpath", "-a", join(directory, "private-gitconfig"));
    await writeFile(join(directory, "private-gitconfig"), "[user]\n\tname = WSL Original\n\temail = wsl@example.com\n");
    await runWsl("git", "-C", wslPath, "init");
    await runWsl("git", "-C", wslPath, "config", "--local", "user.name", "WSL Project");
    await runWsl("git", "-C", wslPath, "config", "--local", "user.email", "project@example.com");
    server = new VykorHttpServer({ storePath: join(directory, "sessions.db"), token: "instance", logger: () => {},
      getSettingsForCwd: async () => ({ model: "test", agentEnvironment: { kind: "wsl", distribution: wslDistribution,
        env: { GIT_CONFIG_GLOBAL: globalConfig } } }) as never,
    });
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(cwd);
    const grant = await openDesktopDocument(url, "instance", "vykor-desktop://app");
    closeDocument = grant.close;
    const headers = { authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), ...grant.headers };
    const result = await fetch(`${url}/projects/git/settings?environment=wsl&projectId=${project.id}`, { headers });
    expect(result.status).toBe(200);
    const before = await result.json();
    expect(before).toMatchObject({ agentGit: { environment: "wsl", available: true, distribution: wslDistribution },
      globalIdentity: { configuredName: "WSL Original" }, projectIdentity: { configuredName: "WSL Project" } });
    const response = await fetch(`${url}/projects/git/identity`, { method: "PATCH", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ environment: "wsl", projectId: project.id, target: before.target, scope: "global",
        expectedName: "WSL Original", expectedEmail: "wsl@example.com", name: "WSL Changed", email: "changed@example.com" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ target: before.target, globalIdentity: { configuredName: "WSL Changed" },
      projectIdentity: { configuredName: "WSL Project" } });
    expect(await runWsl("git", "config", "--file", globalConfig, "user.name")).toBe("WSL Changed");
  } finally {
    await closeDocument?.();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
