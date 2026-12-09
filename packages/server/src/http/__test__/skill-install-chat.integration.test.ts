import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamingMessageClient, ToolResultMessage } from "@vykor/agent-contracts";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import { getProjectConfigDir, getSkillsDir } from "@vykor/host-config";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_SESSION_ORIGIN, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

import {
  skillZipBody as skillBody,
  skillZipFixture as fixtureZip,
  skillZipName as name,
  skillZipTemplateName as templateName,
} from "../../../../../tests/helpers/skill-zip-fixture.js";

type UploadedZip = { draftId: string; assetId: string };
const runTimeoutMs = 15_000;

beforeEach(() => {
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function resultText(result: ToolResultMessage) {
  return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
}

it.each(["attachment", "path"] as const)("installs a wrapped ZIP from %s and loads its body in the original chat", async (source) => {
  const directory = mkdtempSync(join(tmpdir(), "vykor-chat-skill-zip-"));
  const config = join(directory, "config");
  vi.stubEnv("VYKOR_CONFIG_DIR", config);
  vi.stubEnv("VYKOR_DATA_DIR", join(config, "data"));
  const projectPath = join(directory, "project");
  mkdirSync(projectPath);
  const path = join(directory, "downloaded skill.zip");
  const scope = source === "attachment" ? "personal" : "project";
  const installed = join(scope === "personal" ? getSkillsDir() : join(getProjectConfigDir(projectPath), "skills"), name);
  const skillPath = join(installed, "SKILL.md");
  const personalSkillDirectory = join(getSkillsDir(), name);
  const personalSkillPath = join(personalSkillDirectory, "SKILL.md");
  const installPrompt = source === "attachment" ? "安装这个技能" : `安装 ${path} 到当前项目`;
  const invokePrompt = `请调用 ${name}`;
  const token = "chat-skill-integration";
  const modelPrompts: string[] = [];
  let loaded: ToolResultMessage | undefined;
  let listed: ToolResultMessage | undefined;
  const client: StreamingMessageClient = {
    async *streamMessage({ messages, tools }) {
      const userIndex = messages.findLastIndex((message) => message.type === "user");
      const user = messages[userIndex];
      const text = user?.type === "user" ? (typeof user.content === "string" ? user.content :
        user.content.map((part) => part.type === "text" ? part.text : "").join("\n")) : "";
      const results = messages.slice(userIndex + 1).filter((message) => message.type === "tool_result");
      modelPrompts.push(text);
      expect(tools?.map((tool) => tool.name)).not.toContain("InstallSkill");
      if (text.includes(invokePrompt)) {
        if (!results.length) {
          yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "load-skill", name: "Skill", input: { name } } };
          yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "list-skills", name: "ListSkills", input: {} } };
          yield { type: "complete", stopReason: "tool_use" };
          return;
        }
        loaded = results.find((result) => result.toolUseId === "load-skill");
        listed = results.find((result) => result.toolUseId === "list-skills");
        yield { type: "text_delta", delta: "技能正文已读取。" };
      } else {
        yield { type: "text_delta", delta: "收到。" };
      }
      yield { type: "complete", stopReason: "end_turn" };
    },
  };
  const server = new VykorHttpServer({
    token,
    storePath: join(directory, "sessions.db"),
    outsideProjectWorkspaceRoot: join(directory, "workspaces"),
    executionSurface: "desktop_managed",
    settings: {
      model: "test-model", apiFormat: "openai", maxTurns: 4,
      permission: { mode: "ask", autoApproveTools: ["Skill", "ListSkills"] },
      plugins: { enabled: false }, memory: { enabled: false }, sandbox: { enabled: false },
      agentEnvironment: { kind: "native" },
    },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({ ...options, client });
      return { agent, host: agent.host };
    },
    logger: () => {},
  });

  let desktop: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    if (source === "path") {
      // Identical personal instructions must not stand in for the project installation.
      mkdirSync(personalSkillDirectory, { recursive: true });
      writeFileSync(personalSkillPath, `---\nname: ${name}\ndescription: Personal fallback\n---\n\n${skillBody}\n`);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: projectPath, stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "--allow-empty", "-qm", "fixture");
    }
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(projectPath);
    desktop = await openDesktopDocument(url, token, DESKTOP_SESSION_ORIGIN, [project.id]);
    const headers = {
      ...desktop.headers, authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
    };
    const post = (route: string, body: unknown) => server.app.request(route, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const libraryID = server.store.libraryId;
    const created = await post("/sessions", {
      id: "ordinary-" + randomUUID(), libraryID, projectId: project.id,
      location: source === "path" ? "worktree" : "current", permissionMode: "ask",
    });
    const creation = await created.json() as { session: { id: string; cwd: string } };
    expect(created.status, JSON.stringify(creation)).toBe(201);
    const { session } = creation;
    if (source === "path") expect(session.cwd).not.toBe(projectPath);
    const publishedSkill = () => server.application.resolveStandaloneSkills?.(session.cwd, project.path)
      ?.find(skill => skill.name === name);
    const other = server.application.commands.createSession({ cwd: projectPath, projectId: project.id, model: "test-model" });
    const submit = async (text: string, attachment?: UploadedZip) => {
      const response = await post(`/sessions/${session.id}/prompts`, {
        id: "ordinary-" + randomUUID(), libraryID, items: [{ type: "text", text }],
        ...(attachment ? { attachments: [{ assetId: attachment.assetId }], attachmentDraftIDs: [attachment.draftId] } : {}),
      });
      const receipt = await response.json() as { runID: string };
      expect(response.status, JSON.stringify(receipt)).toBe(202);
      expect(receipt.runID).toBeTruthy();
      return receipt.runID;
    };
    const finish = async (runID: string) => {
      const run = await server.application.runControl.awaitRun(session.id, runID, { timeoutMs: runTimeoutMs });
      expect(run).toMatchObject({ status: "completed" });
      return run.output;
    };
    const approvals = (runID: string) => server.application.permissions.listRequests({ sessionId: session.id })
      .filter((request) => request.runId === runID);
    const decide = async (runID: string, status: "approved" | "denied", beforeReply?: () => void) => {
      await vi.waitFor(() => {
        const status = server.store.runs.getRun(runID)?.status;
        expect(approvals(runID).length > 0 || status === "completed" || status === "failed").toBe(true);
      }, { timeout: runTimeoutMs });
      expect(approvals(runID)).toMatchObject([{ status: "pending", toolName: "InstallSkill" }]);
      const [request] = approvals(runID);
      beforeReply?.();
      const reply = (sessionID: string) => post(`/permissions/${request!.id}/reply`, { libraryID, sessionID, runID,
        status, decision: "once" });
      expect((await reply(other.id)).status).toBe(403);
      const decision = await reply(session.id);
      expect(decision.status, await decision.text()).toBe(200);
      const output = await finish(runID);
      expect(approvals(runID)).toMatchObject([{ status, decision: "once" }]);
      return output;
    };
    const uploadZip = async (): Promise<UploadedZip> => {
      const draftId = randomUUID();
      const response = await server.app.request(`/attachments/drafts/${draftId}`, {
        method: "POST", body: new Uint8Array(fixtureZip), headers: { ...headers,
          "content-type": "application/zip", "x-vykor-filename": "downloaded.zip" },
      });
      const asset = await response.json() as { id: string };
      expect(response.status, JSON.stringify(asset)).toBe(201);
      return { draftId, assetId: asset.id };
    };

    let upload: UploadedZip | undefined;
    if (source === "attachment") {
      const draft = await uploadZip();
      expect(server.store.runs.listRuns(session.id)).toHaveLength(0);
      const passive = await submit("先看看这个 ZIP，暂时不要安装这个技能。", draft);
      const passiveRun = await server.application.runControl.awaitRun(session.id, passive, { timeoutMs: runTimeoutMs });
      expect(["completed", "failed"]).toContain(passiveRun?.status);
      expect(approvals(passive)).toHaveLength(0);
      expect(existsSync(skillPath)).toBe(false);
      upload = await uploadZip();
    } else {
      const denied = await decide(await submit(installPrompt), "denied");
      expect(denied).toMatch(/拒绝|取消|未获|denied/i);
      expect(existsSync(path)).toBe(false);

      const shadowDirectory = join(getProjectConfigDir(session.cwd), "skills", name);
      const shadowPath = join(shadowDirectory, "SKILL.md");
      const shadow = `---\nname: ${name}\ndescription: Worktree fixture\n---\n\nKeep this worktree skill.\n`;
      mkdirSync(shadowDirectory, { recursive: true });
      writeFileSync(shadowPath, shadow);
      writeFileSync(path, fixtureZip);
      expect(await decide(await submit(installPrompt), "approved")).toMatch(/同名|冲突/);
      expect(existsSync(skillPath)).toBe(false);
      expect(readFileSync(shadowPath, "utf8")).toBe(shadow);
      rmSync(shadowPath);
      rmSync(path);
      await vi.waitFor(() => expect(publishedSkill()).toMatchObject({
        path: personalSkillPath, source: "user", content: expect.stringContaining(skillBody),
      }), { timeout: runTimeoutMs });
    }
    expect(existsSync(skillPath)).toBe(false);
    const previousModelCalls = modelPrompts.length;
    const installation = await submit(installPrompt, upload);
    const output = await decide(installation, "approved", () => {
      expect(existsSync(skillPath)).toBe(false);
      if (source === "path") {
        // The local path becomes readable only after the permission request is already waiting.
        expect(existsSync(path)).toBe(false);
        writeFileSync(path, fixtureZip);
      }
    });
    expect(modelPrompts).toHaveLength(previousModelCalls);
    expect(output).toContain(name);
    expect(output).toContain(source === "attachment" ? "个人" : "当前项目");
    if (upload) {
      const request = (sessionId: string) => server.app.request(`/sessions/${sessionId}/attachments/${upload!.assetId}/content`, { headers });
      expect((await request(other.id)).status).toBe(404);
      const original = await request(session.id);
      expect(original.status).toBe(200);
      expect(Buffer.from(await original.arrayBuffer())).toEqual(fixtureZip);
    }

    await vi.waitFor(() => expect(publishedSkill()).toMatchObject({
      path: skillPath, content: expect.stringContaining(skillBody),
    }), { timeout: runTimeoutMs });
    await finish(await submit(invokePrompt));
    expect(loaded).toBeDefined();
    expect(loaded?.isError).not.toBe(true);
    expect(resultText(loaded!)).toContain(skillBody);
    expect(resultText(loaded!).replaceAll("\\", "/")).toContain(skillPath.replaceAll("\\", "/"));
    expect(listed).toBeDefined();
    expect(listed?.isError).not.toBe(true);
    expect(resultText(listed!)).toContain(name);
    expect(resultText(listed!)).not.toContain(templateName);
    expect(readFileSync(join(installed, "references", "guide.md"), "utf8")).toBe("Original reference.");
    expect(readFileSync(join(installed, "scripts", "check.js"), "utf8")).toContain("orchard-218");
    expect(readFileSync(join(installed, "templates", "sample", "SKILL.md"), "utf8")).toContain(templateName);

    if (source === "path") {
      const oldSkill = readFileSync(skillPath, "utf8");
      const reference = join(installed, "references", "guide.md");
      const existingReference = "Keep this edited reference.";
      writeFileSync(reference, existingReference);
      expect(await decide(await submit(installPrompt), "approved")).toMatch(/同名|冲突/);
      expect(readFileSync(skillPath, "utf8")).toBe(oldSkill);
      expect(readFileSync(reference, "utf8")).toBe(existingReference);
    }
  } finally {
    await desktop?.close();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
