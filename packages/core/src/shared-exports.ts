export { validateToolInput } from "./engine/tools/tool-input-schema.js";
export * from "./engine/results/index.js";
export {
  DEFAULT_MODEL_RETRY_POLICY,
  normalizeModelRetryPolicy,
  nextModelRetryDelay,
  waitForModelRetry,
  type ModelRetryPolicy,
  type RetryCounters,
  type NextModelRetryDelayInput,
} from "./engine/model/model-retry.js";
export {
  streamBufferedModelWithRetry,
  type BufferedModelRetryOptions,
} from "./engine/model/buffered-model-retry.js";
export {
  formatToolResultForModel,
  toolFeedbackFields,
  externalToolMetadata,
  validHostFileFacts,
} from "./engine/tools/tool-result-feedback.js";
export { toolDefinitionIdentity } from "./engine/tools/tool-definition-identity.js";
export {
  executeCheckedTools,
  type CheckedToolExecutionOptions,
  type CheckedToolExecutionResult,
} from "./engine/tools/checked-tool-execution.js";
export {
  applyTrajectoryTracker,
  createTrajectoryLoopControl,
  DefaultTrajectoryTracker,
  type TrajectoryCall,
  type TrajectoryEvent,
  type TrajectoryLoopControl,
  type TrajectoryTracker,
} from "./engine/trajectory/tracker.js";
export {
  CompactService,
  type CompactContext,
  type CompactContextSection,
  type CompactContextProvider,
} from "./engine/compaction/compact-service.js";
export { CostTracker } from "./engine/usage/cost-tracker.js";

export {
  assembleContextUsageSnapshot,
  createTip,
  evaluateTips,
  formatContextUsageReport,
  messagesToLedgerSegments,
  toolSchemasToLedgerSegments,
  type AssembleContextUsageInput,
  type ContextUsageBucket,
  type ContextUsageSnapshot,
  type ContextUsageSource,
  type ContextUsageTip,
  type ContextUsageTipCode,
  type ModelSwitchContext,
  type ToolSchemaInput,
  type ToolSchemaKind,
} from "./context-budget/index.js";
export { retryWithBackoff } from "./utils/retry.js";
export { estimateTokens } from "./utils/token-counter.js";
export {
  sanitizeMessageHistory,
  boundaryFallsInsideToolGroup,
  toolUseIds,
  toolResultId,
  isToolResultMessage,
} from "./utils/message-history.js";
