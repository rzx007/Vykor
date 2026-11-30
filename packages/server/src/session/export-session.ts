import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { getDataDir } from "@vykor/host-config";

import { isCommittedModelPart, withoutGeneratedImageOutput } from "@vykor/domain-contracts/sessions";
import { readPluginUiAction } from "@vykor/domain-contracts/plugin-apps/history";
import type { SessionInputRecord, SessionMessagePartRecord, SessionMessageRecord, SessionRecord, SessionRunRecord } from "@vykor/domain-contracts/sessions";
import { publicToolResult } from "@vykor/agent-contracts";
import { isCommittedPublicTextPart, publicTextFromParts } from "./transcript-text.js";

export type SessionExportFormat = "md" | "json";

export interface BuildSessionExportInput {
  session: SessionRecord;
  inputs: SessionInputRecord[];
  messages: SessionMessageRecord[];
  parts: SessionMessagePartRecord[];
  runs?: SessionRunRecord[];
  format: SessionExportFormat;
  filename?: string;
}

export interface SessionExportResult {
  format: SessionExportFormat;
  filepath: string;
  messageCount: number;
}

const REDACTED_CONTENT = "[redacted: sensitive content]";

function hasSensitiveInput(inputs: SessionInputRecord[]): boolean {
  return inputs.some((item) => item.metadata.sensitiveInput === true
    // Preserve the export boundary of records produced before the generic marker.
    || item.metadata.autoReviewSensitive === true);
}

function partsForMessage(
  messageId: string,
  parts: SessionMessagePartRecord[],
): SessionMessagePartRecord[] {
  return parts
    .filter((part) => part.messageId === messageId)
    .filter(isCommittedModelPart)
    .sort((a, b) => a.seq - b.seq);
}

function textFromParts(parts: SessionMessagePartRecord[]): string {
  return publicTextFromParts(parts, "", { requireCommitted: true });
}

function markdownFromParts(parts: SessionMessagePartRecord[]): string {
  return parts
    .flatMap((part) => {
      if (isCommittedPublicTextPart(part)) {
        return part.text ? [part.text] : [];
      }
      if (part.type === "attachment") {
        return [
          `[附件: ${part.displayName} | ${part.mediaType} | ${part.sizeBytes} bytes | assetId=${part.assetId}]`,
        ];
      }
      return [];
    })
    .join("\n");
}

function buildMarkdown(input: BuildSessionExportInput): string {
  input = publicExportInput(input);
  const sensitiveSession = hasSensitiveInput(input.inputs);
  const lines = [
    "# Vykor Conversation Export",
    "",
    `- **Date:** ${new Date().toISOString()}`,
    `- **Model:** ${input.session.model}`,
    `- **Session:** ${input.session.id}`,
    `- **Messages:** ${input.messages.length}`,
    "",
    "---",
    "",
  ];

  for (const message of [...input.messages].sort((a, b) => a.seq - b.seq)) {
    if (sensitiveSession) {
      lines.push(`## ${message.role}`, "", REDACTED_CONTENT, "", "---", "");
      continue;
    }
    const messageParts = partsForMessage(message.id, input.parts);
    if (message.role === "user") {
      lines.push("## User", "", markdownFromParts(messageParts), "", "---", "");
      continue;
    }
    if (message.role === "system") {
      lines.push("## System", "", markdownFromParts(messageParts), "", "---", "");
      continue;
    }

    lines.push("## Assistant", "", textFromParts(messageParts) || "", "");
    for (const part of messageParts.filter((candidate) => candidate.type === "tool")) {
      lines.push(
        `**Tool call: \`${part.toolName ?? "unknown"}\`**`,
        "```json",
        JSON.stringify(part.input ?? {}, null, 2),
        "```",
        "",
      );
      if (part.output !== undefined) {
        const text = typeof part.output === "string"
          ? part.output
          : JSON.stringify(part.output, null, 2);
        const status = part.isError ? "error" : "ok";
        lines.push(`### Tool result (${status})`, "```", text.slice(0, 4000), "```", "");
      }
    }
    lines.push("---", "");
  }

  const actions = uiActionFacts(input, sensitiveSession);
  if (actions.length) lines.push("## Plugin UI actions", "", "```json", JSON.stringify(actions, null, 2), "```", "");
  return lines.join("\n");
}

function uiActionFacts(input: BuildSessionExportInput, sensitiveSession: boolean) {
  return (input.runs ?? []).flatMap(run => {
    const action = readPluginUiAction(run.metadata);
    if (run.sessionId !== input.session.id || !action) return [];
    return [{ runId: run.id, status: run.status, createdAt: run.createdAt, finishedAt: run.finishedAt,
      uiAction: sensitiveSession ? { instanceId: action.instanceId, executionState: action.executionState, content: REDACTED_CONTENT } : action }];
  });
}

function buildJson(input: BuildSessionExportInput): string {
  input = publicExportInput(input);
  const sensitiveSession = hasSensitiveInput(input.inputs);
  const messages = [...input.messages]
    .sort((a, b) => a.seq - b.seq)
    .map((message) => {
      if (sensitiveSession) {
        return { role: message.role, content: REDACTED_CONTENT, parts: [] };
      }
      const messageParts = partsForMessage(message.id, input.parts);
      if (message.role === "user" || message.role === "system") {
        return { role: message.role, content: textFromParts(messageParts), parts: messageParts };
      }
      return {
        role: "assistant",
        ...(message.metadata.presentation && typeof message.metadata.presentation === "object"
          && (message.metadata.presentation as { kind?: unknown }).kind === "plugin_ui_action"
          ? { metadata: { presentation: { kind: "plugin_ui_action" } } } : {}),
        content: textFromParts(messageParts) || null,
        parts: messageParts,
        tool_uses: messageParts
          .filter((part) => part.type === "tool" && part.toolUseId && part.toolName)
          .map((part) => ({
            id: part.toolUseId,
            name: part.toolName,
            input: part.input ?? {},
            ...(part.output !== undefined ? { output: part.output } : {}),
            ...(part.isError !== undefined ? { is_error: part.isError } : {}),
          })),
      };
    });

  return JSON.stringify(
    {
      session_id: input.session.id,
      model: input.session.model,
      exported_at: new Date().toISOString(),
      message_count: input.messages.length,
      inputs: [...input.inputs].sort((a, b) => a.seq - b.seq).map((item) =>
        sensitiveSession
          ? { ...item, content: REDACTED_CONTENT, items: [], attachments: [] }
          : item
      ),
      messages,
      ui_actions: uiActionFacts(input, sensitiveSession),
    },
    null,
    2,
  );
}

function publicExportInput(input: BuildSessionExportInput): BuildSessionExportInput {
  return { ...input, parts: input.parts.map(withoutGeneratedImageOutput).map(part => ({ ...part,
    ...(part.output !== undefined ? { output: publicToolResult(part.output) } : {}),
    metadata: publicToolResult(part.metadata) as Record<string, unknown>,
  })) };
}

export async function writeSessionExport(input: BuildSessionExportInput): Promise<SessionExportResult> {
  if (input.messages.length === 0) {
    throw new Error("No messages to export.");
  }

  const dir = join(getDataDir(), "exports");
  await mkdir(dir, { recursive: true });

  const defaultName = `export-${Date.now()}.${input.format === "json" ? "json" : "md"}`;
  const filename = input.filename?.trim() || defaultName;
  const filepath = isAbsolute(filename) || filename.includes("/") || filename.includes("\\")
    ? filename
    : join(dir, filename);

  const content = input.format === "json" ? buildJson(input) : buildMarkdown(input);
  await writeFile(filepath, content, "utf-8");

  return {
    format: input.format,
    filepath,
    messageCount: input.messages.length,
  };
}
