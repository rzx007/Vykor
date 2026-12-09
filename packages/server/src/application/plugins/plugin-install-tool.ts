import type { ToolDefinition, ToolResult } from "@vykor/agent-contracts";
import type { PluginService } from "../settings-api.js";
import { publishPluginMutation, type PluginInstallLifecycle } from "./plugin-publication.js";

const reply = (text: string, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

/** The daemon owns installation; the model only selects a source. */
export function createPluginInstallTool(
  plugins: PluginService,
  lifecycle: PluginInstallLifecycle,
): ToolDefinition {
  return {
    name: "PluginInstall",
    description: "Install a Vykor Native Plugin from a .zip/.tar/.tar.gz/.tgz file or a Git URL. Preview the identity and permissions and ask for approval before installing. Plugin capabilities become usable in later turns once prepared.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["archive", "git"] },
        path: { type: "string", description: "Absolute local plugin archive path, for source=archive" },
        url: { type: "string", description: "Git URL, for source=git" },
        ref: { type: "string", description: "Optional Git branch, tag, or commit" },
      },
      required: ["source"],
    },
    async execute(input, context) {
      if (!context.requestPermission) return reply("对话安装需要可用的权限审批入口。", true);
      const source = input.source;
      if (source !== "archive" && source !== "git") return reply("source 必须是 archive 或 git。", true);
      if (source === "archive" && (typeof input.path !== "string" || !input.path.trim())) {
        return reply("请提供本地插件包路径。", true);
      }
      if (source === "git" && (typeof input.url !== "string" || !input.url.trim())) {
        return reply("请提供 Git URL。", true);
      }
      if (input.ref !== undefined && typeof input.ref !== "string") return reply("ref 必须是字符串。", true);
      try {
        if (source === "archive" && (!plugins.previewArchive || !plugins.installArchive)) return reply("当前服务不支持插件包安装。", true);
        if (source === "git" && (!plugins.previewGit || !plugins.installGit)) return reply("当前服务不支持 Git 插件安装。", true);
        const candidate = source === "archive"
          ? await plugins.previewArchive!({ cwd: context.cwd, archivePath: input.path as string })
          : await plugins.previewGit!({ cwd: context.cwd, url: input.url as string, ...(input.ref ? { ref: input.ref as string } : {}) });
        const origin = source === "archive" ? input.path as string : `${input.url}@${"commit" in candidate ? candidate.commit : ""}`;
        const reason = [
          `确认安装插件 ${candidate.identity.displayName ?? candidate.identity.name} (${candidate.identity.id}, v${candidate.identity.version})？`,
          `来源：${origin}`,
          `申请权限：${candidate.requestedPermissions.length ? candidate.requestedPermissions.join("、") : "无"}`,
        ].join("\n");
        const approval = await context.requestPermission({
          toolName: "PluginInstall",
          reason,
          input: {
            ...input,
            preview: structuredClone({
              identity: candidate.identity,
              requestedPermissions: candidate.requestedPermissions,
              ...("archiveDigest" in candidate ? { archiveDigest: candidate.archiveDigest } : {
                sourceDigest: candidate.sourceDigest, commit: candidate.commit,
              }),
            }),
          },
        });
        if (approval.status !== "approved") return reply("已取消插件安装。");
        const approvedPermissions = candidate.approvalRequired ? candidate.requestedPermissions : [];
        const validateBeforeCommit = async () => {
          if (context.abortSignal?.aborted || context.runAbortSignal?.aborted)
            throw new Error("操作已取消，未安装插件。");
        };
        await validateBeforeCommit();
        const { result, notification } = await publishPluginMutation("install", lifecycle, async beforePublish => {
          const checks = { approvedPermissions, ...(beforePublish && { beforePublish }), validateBeforeCommit };
          if (source === "archive" && "archiveDigest" in candidate)
            return plugins.installArchive!({
              cwd: context.cwd,
              archivePath: input.path as string,
              expectedArchiveDigest: candidate.archiveDigest,
              ...checks,
            });
          if (source === "git" && "sourceDigest" in candidate)
            return plugins.installGit!({
              cwd: context.cwd,
              url: input.url as string,
              ...(input.ref ? { ref: input.ref as string } : {}),
              expectedSourceDigest: candidate.sourceDigest,
              ...checks,
            });
          throw new Error("插件来源与预览结果不一致。");
        });
        if (notification) {
          const { error } = notification;
          return reply(`${result.message} 会话能力刷新未启动，可在任务结束后使用 /reload-plugins：${error instanceof Error ? error.message : String(error)}`);
        }
        return reply(`${result.message} 能力就绪后可在后续对话中使用。`);
      } catch (error) {
        return reply(error instanceof Error ? error.message : String(error), true);
      }
    },
  };
}
