import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { AgentRunToolContribution, ToolDefinition, ToolResult } from "@vykor/agent-contracts";
import { readSkillInstallRequest } from "@vykor/domain-contracts/inputs";
import type { SessionInputRecord } from "@vykor/domain-contracts/sessions";
import { MAX_PLUGIN_ARCHIVE_BYTES } from "@vykor/plugin-sources";
import type { AttachmentContentReader } from "../attachments/tools/attachment-access.js";
import type { SkillManagementService } from "./skill-management-service.js";

interface SkillInstallCommandOptions {
  skills: Pick<SkillManagementService, "installArchive">;
  attachments: AttachmentContentReader;
  cwd: string;
  projectSkillRoot?: string;
  refreshSkills(): Promise<void>;
  permitsTool(tool: ToolDefinition, args: Record<string, unknown>): Promise<boolean>;
}

export function createSkillInstallCommand(input: SessionInputRecord, options: SkillInstallCommandOptions): {
  tool: AgentRunToolContribution;
  args: Record<string, unknown>;
} | undefined {
  const request = input.delivery === "queue" && readSkillInstallRequest(input.items);
  if (!request) return;
  const path = request.source === "path" ? request.path : undefined;
  const archives = !path ? input.attachments.filter(item => /\.zip$/iu.test(item.displayName)) : [];
  const attachment = archives.length === 1 ? archives[0] : undefined;
  if (!attachment && (!path || !isAbsolute(path) ||
      (process.platform === "win32" && !/^[a-z]:/iu.test(path)))) return;

  const { scope } = request;
  const args = { scope, ...(attachment ? { attachment_id: attachment.assetId, filename: attachment.displayName } : { path }) };
  const definition: ToolDefinition = {
    name: "InstallSkill",
    description: `安装已在聊天中指定的技能 ZIP 到${scope === "project" ? "当前项目" : "个人范围"}。`,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, { type: "string", enum: [value] }])),
      required: Object.keys(args),
      additionalProperties: false,
    },
    execution: { domain: "control_plane", supportedEnvironments: ["local", "wsl"] },
    async execute(_args, context) {
      const signal = context.abortSignal;
      let bytes: Uint8Array;
      try {
        bytes = attachment
          ? (await options.attachments.readContent({ authorizationSessionId: input.sessionId, assetId: attachment.assetId, signal })).bytes
          : await readLocalZip(path!, signal, actual => options.permitsTool(definition, { ...args, path: actual }));
      } catch {
        signal?.throwIfAborted();
        return failure(attachment
          ? "无法读取技能附件，请确认 ZIP 仍可在当前对话中访问。"
          : "无法读取本机技能 ZIP，请检查文件路径、权限和大小（上限 100 MiB）。");
      }
      try {
        const receipt = await options.skills.installArchive(bytes, scope === "project"
          ? { scope: "project", projectPath: options.projectSkillRoot ?? options.cwd }
          : { scope: "personal" }, signal, {
          cwd: options.cwd,
          projectSkillRoot: options.projectSkillRoot,
        });
        await options.refreshSkills();
        const destination = receipt.scope === "project" ? "当前项目" : "个人范围";
        const text = receipt.status === "installed"
          ? `已将技能 ${receipt.name} 安装到${destination}。`
          : `技能 ${receipt.name} 已在${destination}安装，内容相同。`;
        return { content: [{ type: "text", text: `${text} 下一条消息即可使用。` }], executionState: "completed" };
      } catch (error) {
        signal?.throwIfAborted();
        return failure(error instanceof Error ? error.message : "技能安装失败。");
      }
    },
  };
  return { tool: { definition, permission: "runtime-confirm-once", reportsNotStarted: true }, args };
}

async function readLocalZip(path: string, signal: AbortSignal | undefined, permits: (path: string) => Promise<boolean>): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const actual = await realpath(path);
  if (!await permits(actual)) throw new Error("Unreadable skill archive");
  const expected = await lstat(actual);
  if (!expected.isFile()) throw new Error("Unreadable skill archive");
  signal?.throwIfAborted();
  const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino ||
        info.size > MAX_PLUGIN_ARCHIVE_BYTES) throw new Error("Invalid skill archive");
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({ autoClose: false, end: MAX_PLUGIN_ARCHIVE_BYTES, signal })) chunks.push(chunk);
    return Buffer.concat(chunks);
  } finally {
    await file.close();
  }
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true, executionState: "not_started" };
}
