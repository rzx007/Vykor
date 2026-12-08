import type { ToolContext, ToolDefinition } from "@vykor/agent-contracts";
import { appendUserProfileUpdate, changePersonalMemory } from "@vykor/prompts";
import type { ExecuteSessionRunInput } from "./session-run-executor.js";

export function createPersonalMemoryEditTool(
  identity: ExecuteSessionRunInput,
  assertSource: () => void,
  permits: (tool: ToolDefinition, args: Record<string, unknown>) => Promise<boolean>,
): ToolDefinition {
  const { sessionId, runId, inputId } = identity;
  function assertCurrent(context: ToolContext) {
    assertSource();
    const agent = context.agent;
    const scope = agent?.scope;
    if (!agent || context.sessionId !== sessionId || scope?.sessionId !== sessionId ||
      scope.agentId !== sessionId || scope.runId !== runId || scope.inputId !== inputId) {
      throw new Error("The original conversation is unavailable.");
    }
    scope.signal.throwIfAborted();
    context.abortSignal?.throwIfAborted();
    context.runAbortSignal?.throwIfAborted();
    const applied = agent.getAppliedInputState?.();
    if (applied?.inputIds.length !== 1 || applied.inputIds[0] !== inputId) {
      throw new Error("Submit a new message to change personal memory after adding a follow-up.");
    }
  }

  const tool: ToolDefinition = {
    name: "EditPersonalMemory",
    description: "Use only when the user explicitly asks in the current message to remember, correct or forget a cross-project personal preference. For add, provide only the new note in content. For replace or remove, copy the complete original lines including Markdown and whitespace into previousContent. Also provide the new content for replace. If the original note is ambiguous or unavailable, ask the user to identify it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        operation: { type: "string", enum: ["add", "replace", "remove"] },
        previousContent: { type: "string" },
        content: { type: "string" },
      },
      required: ["operation"],
    },
    execution: { domain: "control_plane", supportedEnvironments: ["local", "wsl"] },
    async execute(input, context) {
      try {
        assertCurrent(context);
        const { operation, previousContent, content } = input;
        const beforeCommit = async () => {
          if (!await permits(tool, input)) throw new Error("Current tool policy does not allow changing personal memory.");
          assertCurrent(context);
        };
        if (Object.keys(input).some(key => !["operation", "previousContent", "content"].includes(key))) {
          throw new Error("Unknown personal memory input field.");
        }
        let result: string;
        switch (operation) {
          case "add":
            if (Object.hasOwn(input, "previousContent") || typeof content !== "string") {
              throw new Error("Provide only the new content when adding personal memory.");
            }
            await appendUserProfileUpdate(content, beforeCommit);
            result = "Added the personal memory.";
            break;
          case "replace":
            if (typeof previousContent !== "string" || typeof content !== "string") {
              throw new Error("Provide the complete previousContent and new content for a correction.");
            }
            await changePersonalMemory(previousContent, content, beforeCommit);
            result = "Updated the personal memory.";
            break;
          case "remove":
            if (typeof previousContent !== "string" || Object.hasOwn(input, "content")) {
              throw new Error("Provide only the complete previousContent for removal.");
            }
            await changePersonalMemory(previousContent, undefined, beforeCommit);
            result = "Removed the personal memory.";
            break;
          default:
            throw new Error("Choose add, replace or remove.");
        }
        return {
          content: [{ type: "text", text: result }],
          executionState: "completed",
        };
      } catch (error) {
        return {
          isError: true,
          executionState: "not_started",
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        };
      }
    },
  };
  return tool;
}
