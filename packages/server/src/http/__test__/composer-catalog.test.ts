import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installLocalNativePlugin } from "@vykor/plugins";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_SESSION_ORIGIN, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { SkillLoader } from "@vykor/skills";
import { expect, it, vi } from "vitest";
import { startVykorDaemon } from "../../daemon/default-daemon.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

it("builds both composer catalogs from one verified discovery and checks current files on the next read", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-composer-catalog-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  const cwd = join(root, "project");
  const projectSkills = join(cwd, ".vykor", "skills");
  const releaseBackground = Promise.withResolvers<void>();
  let pauseBackground = false;
  const loadSkills = SkillLoader.prototype.loadFromDirectory;
  const scans = vi.spyOn(SkillLoader.prototype, "loadFromDirectory").mockImplementation(async function (directory, options) {
    if (pauseBackground && directory === projectSkills && options === true) await releaseBackground.promise;
    return loadSkills.call(this, directory, options);
  });
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined;
  let desktop: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const projectSkill = join(projectSkills, "draft-note.md");
    await mkdir(projectSkills, { recursive: true });
    await writeFile(projectSkill, "---\nname: draft-note\ndescription: Draft a note\n---\nWrite a note.\n");

    const sourcePath = join(root, "plugin");
    const manifestDir = join(sourcePath, ".vykor-plugin");
    await mkdir(manifestDir, { recursive: true });
    await writeFile(join(manifestDir, "plugin.json"), JSON.stringify({
      schemaVersion: 1, id: "dev.composer.notes", name: "notes", displayName: "Notes", version: "1.0.0",
      components: { skills: ["./outline.md"] },
    }));
    await writeFile(join(sourcePath, "outline.md"), "---\nname: outline\ndescription: Outline a note\n---\nWrite an outline.\n");
    await writeFile(join(sourcePath, "LICENSE"), "Fixture license");
    const installed = await installLocalNativePlugin({ sourcePath, cwd, scope: "user", approvedPermissions: [] });
    if (installed.status !== "installed") throw new Error(JSON.stringify(installed.diagnostics));
    const digestOnlyFile = join(installed.record.cachePath, "LICENSE");

    const token = "composer-catalog-fixture";
    daemon = await startVykorDaemon({ host: "127.0.0.1", port: 0, token,
      storePath: join(root, "sessions.db"), deferBackgroundActivation: true, logger: () => {} });
    const { url } = daemon.listen;
    const get = (pathname: string, workingDirectory?: string, sessionId?: string, headers?: Record<string, string>) => {
      const endpoint = new URL(pathname, url);
      if (workingDirectory !== undefined) endpoint.searchParams.set("cwd", workingDirectory);
      if (sessionId !== undefined) endpoint.searchParams.set("sessionId", sessionId);
      return fetch(endpoint, { headers: {
        authorization: `Bearer ${token}`,
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        ...headers,
      } });
    };

    expect((await get("/context/composer-catalog")).status).toBe(400);
    vi.mocked(readFile).mockClear();
    const response = await get("/context/composer-catalog", cwd);
    expect(response.status).toBe(200);
    const { approvalMode, ...catalog } = await response.json();
    expect(approvalMode).toBe("ask");
    expect(catalog.commands).not.toContainEqual(expect.objectContaining({ name: "/plan" }));
    expect(catalog).not.toHaveProperty("contextUsage");
    expect(catalog.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "/status", kind: "session" }),
      expect.objectContaining({ name: "/draft-note", kind: "template", source: "project", path: projectSkill }),
      expect.objectContaining({ name: "/notes:outline", kind: "template", source: "plugin" }),
    ]));
    expect(catalog.plugins).toEqual([{
      pluginId: "dev.composer.notes", displayName: "Notes", description: "", version: "1.0.0",
      scope: "user", origin: "native", capabilities: ["skills"],
    }]);
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === projectSkill)).toHaveLength(1);
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === digestOnlyFile)).toHaveLength(1);
    expect(scans.mock.calls.filter(([path, options]) => path === projectSkills && options === true)).toHaveLength(0);

    expect(await (await get("/commands", cwd)).json()).toEqual({ commands: catalog.commands });
    expect(await (await get("/context/plugins", cwd)).json()).toEqual({ plugins: catalog.plugins });

    const model = "claude-sonnet-4-6";
    const project = await daemon.server.application.projects.inspect(cwd);
    const session = daemon.server.store.sessions.create({ cwd, projectId: project.id, model,
      title: "Cold chat", metadata: { runtime: { model } } });
    // The paired request must finish while the Agent's independent watcher bootstrap is pending.
    pauseBackground = true;
    vi.mocked(readFile).mockClear();
    expect((await get(`/sessions/${encodeURIComponent(session.id)}/state?partView=summary`)).status).toBe(200);
    const pairedResponse = await get("/context/composer-catalog", cwd, session.id);
    expect(pairedResponse.status).toBe(200);
    const paired = await pairedResponse.json();
    expect(paired).toMatchObject({ ...catalog, contextUsage: { source: "live_assembly", model } });
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === projectSkill)).toHaveLength(1);
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === digestOnlyFile)).toHaveLength(1);

    releaseBackground.resolve();
    await vi.waitFor(() => expect(daemon?.server.application.resolveStandaloneSkills?.(cwd))
      .toContainEqual(expect.objectContaining({ path: projectSkill })), { timeout: 4000 });

    desktop = await openDesktopDocument(url, token, DESKTOP_SESSION_ORIGIN, [project.id]);
    vi.mocked(readFile).mockClear();
    const warm = await get("/session-sidebar/composer-catalog", undefined, session.id, desktop.headers);
    expect(warm.status).toBe(200);
    expect(await warm.json()).toMatchObject(catalog);
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === projectSkill)).toHaveLength(0);
    expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === digestOnlyFile)).toHaveLength(1);

    await writeFile(digestOnlyFile, "Changed after installation");
    const changed = await (await get("/context/composer-catalog", cwd)).json();
    expect(changed.plugins).toEqual([]);
    expect(changed.commands).not.toContainEqual(expect.objectContaining({ name: "/notes:outline" }));
    expect(changed.commands).toContainEqual(expect.objectContaining({ name: "/draft-note" }));
  } finally {
    releaseBackground.resolve();
    await desktop?.close();
    await daemon?.server.close();
    scans.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
