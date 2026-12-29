export { createDefaultNodeAgent, type DefaultNodeAgentOptions } from "./node/agent/default-agent.js";
export type {
  DefaultNodeAgent,
  HostedAgent,
  NodeAgentHost,
  AgentInspection,
  VykorAgentOptions,
  VykorAgentSubmitOptions,
} from "./node/agent/agent.js";
export type {
  AgentCapabilityOverrides,
  AgentEffectOverrides,
  VykorAgentConfiguration,
} from "./node/agent/agent-options.js";
export type {
  AgentCompactResult,
  ModelVisibleTool,
  VykorAgent,
  VykorAgentRunToolOptions,
} from "./kernel/agent.js";
export { AgentOperationConflictError, type VykorAgentState } from "./kernel/agent-errors.js";
export {
  AgentChildBudgetExceededError,
  AgentRunNotAcceptingInputError,
} from "@vykor/agent-contracts";

// Keep existing root imports for Kernel and Workflow consumers.
export {
  createAgentKernel,
  createBasicAgentKernelRuntime,
  type BasicAgentKernelRuntimeOptions,
  type AgentKernelOptions,
  type AgentKernelRuntime,
  type AgentKernelRuntimeContext,
} from "./kernel/index.js";
export { assertSupportedOutputSchema } from "./kernel/delivery/schema.js";
export type { AgentChildEnvironmentLease, AgentChildEnvironmentProvider } from "./kernel/children/child-agent.js";
export {
  WorkflowHost,
  FileWorkflowRunRepository,
  getWorkflowRunsDir,
  createAgentWorkflowRunner,
  type BoundWorkflowHost,
  type WorkflowBindingOptions,
  type PersistentWorkflowOptions,
  type FileWorkflowRunRepositoryOptions,
  type AgentWorkflowRunnerOptions,
} from "./node/workflow/index.js";

// Host integrations also remain available from the root.
export * from "./node/host-exports.js";

// Hosts must use the same bundle's identity maps as Node capability capture.
export { isToolResultReader } from "@vykor/core";

export { resolveApiClient } from "./node/configuration/default-runtime-provider.js";
