import type { AgentEvent } from "@vykor/agent-contracts";
import type { AgentRunCapabilitySnapshot } from "@vykor/agent-runtime";
import type { PluginAppToolOrigin } from "@vykor/plugin-contracts/runtime";
import type { ToolDefinition } from "@vykor/agent-contracts";
import { toolDefinitionIdentity } from "@vykor/core";

export type ProjectedToolAppOrigin = PluginAppToolOrigin & { sourceToolName?: string };

interface CapturedRun {
  snapshot: AgentRunCapabilitySnapshot;
  calls: Map<string, string>;
  origins: Map<string, ProjectedToolAppOrigin | undefined>;
}

/** Product metadata comes from the actual authorized Run, never a free event field. */
export class ToolAppOriginProjector {
  private readonly runs = new Map<string, CapturedRun>();
  private readonly imageGenerationIdentity: symbol | undefined;

  constructor(imageGenerationTool?: ToolDefinition) {
    this.imageGenerationIdentity = imageGenerationTool && toolDefinitionIdentity(imageGenerationTool);
  }

  capture(snapshot: AgentRunCapabilitySnapshot): () => void {
    const runId = snapshot.scope.runId;
    if (this.runs.has(runId))
      throw new Error(`Tool origins already captured for Run: ${runId}`);
    const captured: CapturedRun = {
      snapshot,
      calls: new Map(),
      origins: new Map(),
    };
    this.runs.set(runId, captured);
    return () => {
      if (this.runs.get(runId) === captured) this.runs.delete(runId);
    };
  }

  readRunCapabilityView(sessionId: string, runId: string): AgentRunCapabilitySnapshot["capabilityView"] | undefined {
    const snapshot = this.runs.get(runId)?.snapshot;
    if (snapshot?.scope.sessionId === sessionId && !snapshot.scope.signal.aborted) {
      return snapshot.capabilityView;
    }
  }

  started(event: Extract<AgentEvent, { type: "tool.started" }>): void {
    const captured = event.context.runId
      ? this.runs.get(event.context.runId)
      : undefined;
    if (captured?.snapshot.scope.sessionId === event.context.sessionId)
      captured.calls.set(event.data.toolUse.id, event.data.toolUse.name);
  }

  isHostImageGeneration(event: Extract<AgentEvent, { type: "tool.started" | "tool.completed" }>): boolean {
    if (!this.imageGenerationIdentity || !event.context.runId) return false;
    const captured = this.runs.get(event.context.runId);
    if (!captured || captured.snapshot.scope.sessionId !== event.context.sessionId) return false;
    const id = event.type === "tool.started" ? event.data.toolUse.id : event.data.toolUseId;
    if (captured.calls.get(id) !== "ImageGeneration") return false;
    const binding = captured.snapshot.capabilityView.tools.get("ImageGeneration");
    return binding?.source?.kind === "agent" && binding.definitionIdentity === this.imageGenerationIdentity;
  }

  async completed(
    event: Extract<AgentEvent, { type: "tool.completed" }>,
  ): Promise<ProjectedToolAppOrigin | undefined> {
    if (
      event.data.result.isError ||
      event.data.result.executionState !== "completed"
    )
      return;
    const captured = event.context.runId
      ? this.runs.get(event.context.runId)
      : undefined;
    if (
      !captured ||
      captured.snapshot.scope.sessionId !== event.context.sessionId
    )
      return;
    const id = event.data.toolUseId;
    const name = captured.calls.get(id);
    if (!name) return;
    if (captured.origins.has(id)) return captured.origins.get(id);
    const tools = captured.snapshot.capabilityView.tools;
    const proxyTarget = event.data.mcpProxyTarget;
    const binding = tools.get(proxyTarget ?? name);
    if (!binding || (proxyTarget && (name !== "McpToolCall"
      || tools.get(name)?.source?.kind !== "builtin" || binding.source?.kind !== "mcp"))) return;
    let origin: ProjectedToolAppOrigin | undefined;
    try {
      origin = await captured.snapshot.resolveToolAppOrigin?.(binding);
    } catch {
      // A changed/unavailable source still produces an ordinary tool result.
    }
    if (origin?.toolName !== (proxyTarget ?? name)) origin = undefined;
    if (origin && proxyTarget) origin = { ...origin, sourceToolName: name };
    captured.origins.set(id, origin);
    return origin;
  }
}
