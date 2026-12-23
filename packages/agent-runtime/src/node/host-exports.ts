export {
  createConfiguredApprovalReviewer,
  type ConfiguredApprovalReviewerOptions,
} from "./review/configured-approval-reviewer.js";
export {
  createCompactContextProvider,
  type CompactContextSources,
} from "./memory/compact-context.js";
export type {
  AgentRememberResult,
  AgentRememberOptions,
  AgentMemoryExecution,
} from "./memory/memory-runtime.js";
export { createRememberTool, type RememberToolOptions } from "./memory/remember-tool.js";

export type { AgentRunCapabilitySnapshot, CapabilityOverride } from "./agent/agent-options.js";
export {
  disabledCapability,
  resolveCapability,
  toAgentCapabilitySnapshot,
  toCapabilitySnapshot,
  unavailableCapability,
  type AgentCapabilitySnapshot,
  type CapabilitySnapshot,
  type ResolvedAgentCapabilities,
  type ResolvedCapability,
} from "./capabilities/capability-resolution.js";
export type {
  RunCapabilityView,
  NodeRunToolBinding,
  RunSkillBinding,
  RunAgentBinding,
  RunMcpServerBinding,
  RuntimeSandboxStatus,
} from "./runtime/node-runtime-resources.js";

export type {
  PluginSelectionCandidate,
  PluginSelectionCatalog,
  PluginSelectionResult,
} from "./plugins/plugin-selection.js";
export { renderPluginDiscoveryContext } from "./plugins/plugin-discovery-context.js";
export {
  createRunCapabilityView,
  PluginPreparationError,
  type RunCapabilitySources,
} from "./plugins/run-capability-view.js";
export {
  discoverVykorExtensions,
  type VykorAgentExtension,
  type VykorExtensionContext,
} from "./plugins/extensions.js";
export { withSharedExtensionDiscovery } from "./plugins/plugin-discovery.js";
export {
  activateDiscoveredPlugins,
  type ActivateDiscoveredPluginsOptions,
} from "./plugins/plugin-activation.js";
export {
  createPluginCapabilityInventory,
  pluginMcpServerId,
  pluginNativeToolEntryId,
  selectPluginInstallationWinners,
  type LoadedPluginInstallation,
  type PluginCapabilityInventory,
  type PluginCapabilityOwner,
} from "./plugins/plugin-capability-inventory.js";
export {
  activateNativePluginTools,
  type NativeToolActivationResult,
} from "./plugins/native-tools/activate.js";
export {
  NativeToolHost,
  NativeToolHostError,
  type NativeToolHostOptions,
  type NativeToolHostState,
} from "./plugins/native-tools/tool-host.js";
export {
  getNativeToolRuntimeSnapshot,
  type NativeToolRuntimeSnapshot,
} from "./plugins/native-tools/status.js";
export type {
  PluginAppBackendPort,
  PluginAppBackendCatalogue,
  CapturedPluginAppBackend,
  PluginAppResultView,
} from "./plugin-apps/plugin-app-backends.js";
export { nativeToolResultToAppResult } from "./plugin-apps/native-plugin-app-backend.js";
export { mcpToolResultToAppResult } from "./plugin-apps/mcp-plugin-app-backend.js";
export type { PluginAppRuntimeHost, PluginAppRuntimeFacts } from "./plugin-apps/plugin-app-runtime.js";

export {
  buildChildAgentWorktreeSlug,
  computeChildAgentWorktreeBaseDir,
  createChildAgentWorktreeManager,
  createDefaultChildEnvironmentProvider,
  createInProcessChildEnvironmentProvider,
  type ChildAgentWorktreeManager,
  type GitRunner,
} from "./children/child-environment.js";
export { loadNodeAgentDefinitions } from "./definitions/definitions.js";
export { createDefaultToolRegistry } from "./tools/default-tool-registry.js";
export {
  createNodeJobBindings,
  type NodeJobBindings,
  type NodeJobBindingsOptions,
} from "./jobs/node-job-bindings.js";
export { redactApprovalText as redactCredentialText } from "./review/approval-secrets.js";
