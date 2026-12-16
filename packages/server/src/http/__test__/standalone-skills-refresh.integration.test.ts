import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { SkillLoader } from "@vykor/skills";
import type { Settings } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { expect, it, vi } from "vitest";
import { zipPluginFixture } from "../../../test-helpers/plugin-archive-fixture.js";
import { createDefaultContextService } from "../../application/default-services/memory/context-service.js";
import { createSkillManagementService } from "../../application/skills/skill-management-service.js";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

it("updates installed, edited, and removed standalone skills on the same Agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-warm-skills-"));
  const cwd = join(root, "project");
  const configDir = join(root, "config");
  const manualDir = join(configDir, "skills", "manual-skill");
  const projectSkills = join(cwd, ".vykor", "skills");
  const healthyRoot = join(cwd, ".agents", "skills");
  const healthyPath = join(healthyRoot, "healthy-skill.md");
  await mkdir(cwd);
  await mkdir(healthyRoot, { recursive: true });
  await mkdir(manualDir, { recursive: true });
  const manualPath = join(manualDir, "SKILL.md");
  const manual = (description: string) => `---\nname: manual-skill\ndescription: ${description}\n---\nManual instructions.\n`;
  await writeFile(manualPath, manual("Original manual instructions"));

  vi.stubEnv("VYKOR_CONFIG_DIR", configDir);
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  const settings: Settings = {
    model: "fixture", provider: "fixture", apiFormat: "openai", maxTurns: 2, permission: { mode: "ask" },
    memory: { enabled: false }, sandbox: { enabled: false },
    customProviders: [{ id: "fixture", displayName: "Fixture", baseUrl: "https://gateway.invalid/v1", apiFormat: "openai",
      models: [{ id: "fixture", displayName: "Fixture" }] }],
  };
  const name = "market-sample";
  const version = "1.0.0";
  const zip = zipPluginFixture({ "SKILL.md": `---\nname: ${name}\ndescription: Market fixture instructions\n---\nRun the fixture.\n`, LICENSE: "MIT example" });
  const sha256 = createHash("sha256").update(zip).digest("hex");
  const release = "skills-v1";
  const skillService = createSkillManagementService({ configDir, projects: { list: () => [] },
    async marketplaceRequest(url) {
      return { status: 200, headers: {}, body: Readable.from([url.pathname.endsWith(".json") ? Buffer.from(JSON.stringify({
        schemaVersion: 1, release, skills: [{ name, id: name, displayName: "Sample", description: "Sample", version, license: "MIT",
          source: { repository: "https://github.com/example/skills", commit: "a".repeat(40), path: "." },
          artifact: { url: `https://github.com/rzx007/vykor-skills/releases/download/${release}/${name}-${version}.zip`, sha256, size: zip.length },
        }],
      })) : zip]) };
    },
  });
  const token = "warm-skills-test";
  const systemPrompts: string[] = [];
  let agentCount = 0;
  const unblockScan = Promise.withResolvers<void>();
  let scanCount = 0;
  let pauseScan = false;
  let rejectScan = true;
  let rejectedScans = 0;
  let healthySkillRead = false;
  const load = SkillLoader.prototype.loadFromDirectory;
  const scans = vi.spyOn(SkillLoader.prototype, "loadFromDirectory").mockImplementation(async function (this: SkillLoader, directory, options) {
    if (directory === join(configDir, "skills") && options === true) {
      if (rejectScan) {
        rejectedScans += 1;
        throw Object.assign(new Error("fixture permission denied"), { code: "EACCES" });
      }
      if (pauseScan) {
        scanCount += 1;
        await unblockScan.promise;
      }
    }
    const skills = await load.call(this, directory, options);
    if (directory === healthyRoot && options === true && skills.some(skill => skill.path === healthyPath)) {
      healthySkillRead = true;
    }
    return skills;
  });
  const server = new VykorHttpServer({
    token, settings, storePath: join(root, "sessions.db"), deferBackgroundActivation: true, logger: () => {},
    services: { skill: skillService },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({ ...options, client: { async *streamMessage(params) {
        systemPrompts.push(String(params.system));
        yield { type: "text_delta", delta: "Reply" };
        yield { type: "complete", stopReason: "end_turn" };
      } } });
      agentCount++;
      return { agent, host: agent.host };
    },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(cwd);
    const session = server.store.sessions.create({ id: randomUUID(), projectId: project.id, cwd, model: "fixture",
      metadata: { runtime: { provider: "fixture", model: "fixture" } } });
    document = await openDesktopDocument(url, token, "vykor-desktop://app", [project.id]);
    const request = (path: string, body: object, method = "POST", headers: HeadersInit = {}) => server.app.request(path, {
      method, body: JSON.stringify(body), headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), ...headers,
      },
    });
    const send = async () => {
      const response = await request(`/sessions/${session.id}/prompts`, {
        libraryID: server.store.libraryId, id: `ordinary-${randomUUID()}`, items: [{ type: "text", text: "say hello" }],
      }, "POST", document!.headers);
      const receipt = await response.json() as { runID: string };
      expect(response.status, JSON.stringify(receipt)).toBe(202);
      await expect(server.application.runControl.awaitRun(session.id, receipt.runID, { timeoutMs: 10_000 }))
        .resolves.toMatchObject({ status: "completed", output: "Reply" });
      await vi.waitFor(() => expect(server.application.runControl.hasWork(session.id)).toBe(false));
      expect(agentCount).toBe(1);
      return systemPrompts.at(-1);
    };
    expect(await send()).toContain("Original manual instructions");
    const workspaceSkills = () => server.application.resolveStandaloneSkills?.(cwd);
    await vi.waitFor(() => expect(rejectedScans).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    await writeFile(healthyPath, "---\nname: healthy-skill\ndescription: Healthy project instructions\n---\nHealthy instructions.\n");
    await vi.waitFor(() => expect(healthySkillRead).toBe(true), { timeout: 4000 });
    const afterInitialFailure = await send();
    expect(afterInitialFailure).toContain("Original manual instructions");
    expect(afterInitialFailure).toContain("Healthy project instructions");
    rejectScan = false;
    await writeFile(manualPath, manual("Original manual instructions"));
    await vi.waitFor(() => expect(workspaceSkills()?.some(skill => skill.name === "manual-skill")).toBe(true));
    const installed = await request("/skills/marketplace/install", { id: name, version, sha256, scope: "personal" });
    expect(installed.status, await installed.clone().text()).toBe(200);
    await vi.waitFor(() => expect(workspaceSkills()?.some(skill => skill.name === name)).toBe(true), { timeout: 4000 });
    expect(await send()).toContain("Market fixture instructions");

    pauseScan = true;
    await writeFile(manualPath, manual("Edited manual instructions"));
    await vi.waitFor(() => expect(scanCount).toBe(1), { timeout: 4000 });
    expect(await send()).toContain("Original manual instructions");
    expect(await send()).toContain("Original manual instructions");
    expect(scanCount).toBe(1);
    pauseScan = false;
    unblockScan.resolve();
    await vi.waitFor(() => expect(workspaceSkills()?.find(skill => skill.name === "manual-skill")?.description)
      .toBe("Edited manual instructions"), { timeout: 4000 });
    expect(await send()).toContain("Edited manual instructions");

    rejectScan = true;
    rejectedScans = 0;
    await writeFile(manualPath, manual("Temporarily unreadable instructions"));
    await vi.waitFor(() => expect(rejectedScans).toBeGreaterThan(0), { timeout: 4000 });
    expect(await send()).toContain("Edited manual instructions");
    rejectScan = false;
    await writeFile(manualPath, manual("Edited manual instructions"));

    const projectSkillDir = join(projectSkills, "manual-skill");
    const projectSkillPath = join(projectSkillDir, "SKILL.md");
    await mkdir(projectSkillDir, { recursive: true });
    await writeFile(projectSkillPath, manual("Project override"));
    await vi.waitFor(() => expect(workspaceSkills()?.find(skill => skill.name === "manual-skill"))
      .toMatchObject({ description: "Project override", source: "project" }), { timeout: 4000 });
    await unlink(projectSkillPath);
    await vi.waitFor(() => expect(workspaceSkills()?.find(skill => skill.name === "manual-skill"))
      .toMatchObject({ description: "Edited manual instructions", source: "user" }), { timeout: 4000 });

    const snapshot = await skillService.list();
    const item = snapshot.skills.find(skill => skill.name === "manual-skill")!;
    const removed = await request(`/skills/${encodeURIComponent(item.id)}`, { expectedContent: manual("Edited manual instructions") }, "DELETE");
    expect(removed.status, await removed.text()).toBe(200);
    await vi.waitFor(() => expect(workspaceSkills()?.some(skill => skill.name === "manual-skill")).toBe(false), { timeout: 4000 });
    const afterRemoval = await send();
    expect(afterRemoval).not.toContain("manual-skill");
    expect(afterRemoval).toContain("Market fixture instructions");
  } finally {
    unblockScan.resolve();
    scans.mockRestore();
    try { await document?.close(); await server.close(); }
    finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  }
}, 30_000);

it("starts watching standalone skills when the desktop opens a session before its first prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-prewarmed-skills-"));
  const cwd = join(root, "project");
  const skillDir = join(cwd, ".vykor", "skills", "prewarmed-skill");
  const skillPath = join(skillDir, "SKILL.md");
  const skill = (description: string, body: string) => `---\nname: prewarmed-skill\ndescription: ${description}\n---\n${body}\n`;
  const initial = "Original prewarmed instructions";
  const updated = "Edited before the first prompt";
  const initialBody = "Instructions from the original file.";
  const updatedBody = "Instructions from the edited file.";
  await mkdir(skillDir, { recursive: true });
  await writeFile(skillPath, skill(initial, initialBody));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DATA_DIR", join(root, "data"));
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");

  const settings: Settings = {
    model: "fixture", provider: "fixture", apiFormat: "openai", maxTurns: 2,
    permission: { mode: "ask", autoApproveTools: ["Skill"] },
    memory: { enabled: false }, sandbox: { enabled: false },
    customProviders: [{ id: "fixture", displayName: "Fixture", baseUrl: "https://gateway.invalid/v1", apiFormat: "openai",
      models: [{ id: "fixture", displayName: "Fixture" }] }],
  };
  const token = "prewarmed-skills-test";
  let agentCount = 0;
  const systemPrompts: string[] = [];
  let skillResult: string | undefined;
  const server = new VykorHttpServer({
    token, settings, storePath: join(root, "sessions.db"), deferBackgroundActivation: true, logger: () => {},
    services: { context: createDefaultContextService({ current: settings }) },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({ ...options, client: { async *streamMessage(params) {
        systemPrompts.push(String(params.system));
        const result = params.messages.find(message => message.type === "tool_result" && message.toolUseId === "load-skill");
        if (!result || result.type !== "tool_result") {
          yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "load-skill", name: "Skill", input: { name: "prewarmed-skill" } } };
          yield { type: "complete", stopReason: "tool_use" };
          return;
        }
        skillResult = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
        yield { type: "text_delta", delta: "Reply" };
        yield { type: "complete", stopReason: "end_turn" };
      } } });
      agentCount++;
      return { agent, host: agent.host };
    },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(cwd);
    const session = server.store.sessions.create({ id: randomUUID(), projectId: project.id, cwd, model: "fixture",
      metadata: { runtime: { provider: "fixture", model: "fixture" } } });
    document = await openDesktopDocument(url, token, "vykor-desktop://app", [project.id]);
    const headers = {
      ...document.headers, authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
    };
    expect(agentCount).toBe(0);
    const opened = await server.app.request(`/session-sidebar/composer-catalog?sessionId=${session.id}`, { headers });
    const catalog = await opened.json();
    expect(opened.status, JSON.stringify(catalog)).toBe(200);
    expect(catalog).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining({ name: "/prewarmed-skill", description: initial })]),
      contextUsage: { source: "live_assembly" },
    });
    expect(agentCount).toBe(1);
    expect(systemPrompts).toHaveLength(0);

    const waitForSkill = (description: string) => vi.waitFor(() => expect(server.application.resolveStandaloneSkills?.(cwd, project.path)
      ?.find(item => item.name === "prewarmed-skill")).toMatchObject({ path: skillPath, description }), { timeout: 5000 });
    await waitForSkill(initial);
    await writeFile(skillPath, skill(updated, updatedBody));
    await waitForSkill(updated);
    expect(systemPrompts).toHaveLength(0);

    const submitted = await server.app.request(`/sessions/${session.id}/prompts`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ libraryID: server.store.libraryId, id: `ordinary-${randomUUID()}`,
        items: [{ type: "text", text: "Use the prewarmed skill." }] }),
    });
    const receipt = await submitted.json() as { runID: string };
    expect(submitted.status, JSON.stringify(receipt)).toBe(202);
    await expect(server.application.runControl.awaitRun(session.id, receipt.runID, { timeoutMs: 10_000 }))
      .resolves.toMatchObject({ status: "completed", output: "Reply" });
    expect(agentCount).toBe(1);
    expect(systemPrompts).toHaveLength(2);
    expect(systemPrompts[0]).toContain(updated);
    expect(systemPrompts[0]).not.toContain(initial);
    expect(skillResult).toContain(updatedBody);
    expect(skillResult).not.toContain(initialBody);
  } finally {
    try { await document?.close(); await server.close(); }
    finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  }
}, 30_000);
