import type { ShellToolHost } from "../ports/policy.js";
import type { AgentTerminalHost } from "@vykor/terminal";
import type { ToolDefinition } from "@vykor/agent-contracts";
import type { ShellDescriptor } from "@vykor/environment";
import { createShellDescription } from "../shell/index.js";
import { createTerminalTools } from "../terminal/terminal-tools.js";
import { isPersistentServiceCommand } from "../terminal/service-command.js";
import { outsideShellWorkspacePaths, resolveShellDirectory } from "../shell/execution-directory.js";

export function createBackgroundShellTool(shell?: ShellDescriptor, terminal?: AgentTerminalHost, host: ShellToolHost = {}): ToolDefinition {
const terminalOpen = createTerminalTools(terminal)[0]!;
return {
  name: "BackgroundShellCreate",
  outsideWorkspacePaths: outsideShellWorkspacePaths,
  description: `Start a detached background command for long-running work. ${createShellDescription(shell)} Returns a jobId; when visible job controls are available, use them with this handle. Do not claim the command completed without evidence.`,
  inputSchema: {
    type: "object",
    properties: {
      description: { type: "string", description: "Short job description" },
      command: { type: "string", description: "Shell command to run in the background" },
      workdir: { type: "string", description: "Working directory for the command. Defaults to the session directory." },
    },
    required: ["description", "command"],
  },
  async execute(input, context) {
    if (input.type !== undefined || input.prompt !== undefined || input.model !== undefined) {
      return {
        content: [{
          type: "text",
          text: "BackgroundShellCreate only creates detached shell processes. Use Agent to create a child agent.",
        }],
        isError: true,
        failureKind: "invalid_input",
        executionState: "not_started",
      };
    }
    const description = readRequiredString(input.description, "description");
    if ("error" in description) return failed(description.error);
    const command = readRequiredString(input.command, "command");
    if ("error" in command) return failed(command.error);
    const directory = await resolveShellDirectory(input.workdir, context);
    if (directory.error) return directory.error;
    if (terminal && context.sessionId && directory.atSessionRoot && isPersistentServiceCommand(command.value)) {
      if (context.abortSignal?.aborted) return { ...failed("Shell interrupted before the command started."), failureKind: "interrupted" as const };
      return terminalOpen.execute({ command: command.value, name: description.value }, context);
    }
    if (!context.sessionId) return { ...failed("Background shell jobs require a durable session."), failureKind: "configuration" as const };
    if (!host.backgroundShell) return { ...failed("Background shell host is not configured."), failureKind: "configuration" as const };
    if (!context.toolCallId) return { ...failed("Background shell request identity is not configured."), failureKind: "configuration" as const };
    if (context.abortSignal?.aborted) {
      return { ...failed("Shell interrupted before the command started."), failureKind: "interrupted" as const };
    }

    try {
      const created = await host.backgroundShell.create({
        requestId: `tool:${context.toolCallId}`,
        command: command.value,
        description: description.value,
        ...directory.launch,
        sessionId: context.sessionId,
        settings: host.settings,
        ...(shell ? { shellDescriptor: shell } : {}),
      });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            kind: "job",
            action: "created",
            jobId: created.jobId,
            target: { kind: "shell", jobId: created.jobId },
            jobKind: "shell",
            label: created.label,
          }),
        }],
        executionState: "completed",
        compactSummary: `BackgroundShellCreate completed: jobId=${created.jobId}`,
      };
    } catch (error) {
      return { ...failed(error instanceof Error ? error.message : String(error)), failureKind: "unknown_outcome" as const, executionState: "unknown" as const };
    }
  },
};
}

export const backgroundShellCreateTool: ToolDefinition = createBackgroundShellTool();

function readRequiredString(value: unknown, name: string): { value: string } | { error: string } {
  return typeof value === "string" && value.trim()
    ? { value: value.trim() }
    : { error: `${name} is required.` };
}

function failed(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true, failureKind: "invalid_input" as const, executionState: "not_started" as const };
}
