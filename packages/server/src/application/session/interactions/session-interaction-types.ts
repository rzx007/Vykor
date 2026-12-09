import type { AppendEventInput } from "@vykor/services";
import type { SessionInputRecord, SessionMessagePartRecord, SessionMessageRecord, SessionRecord, SessionRunRecord } from "@vykor/domain-contracts/sessions";
import type { SessionUserInputItem } from "@vykor/domain-contracts/inputs";
import type { PromptAttachment as AdmitPromptAttachmentInput } from "@vykor/domain-contracts/inputs";
import type { AgentPool } from "../../agent/agent-pool.js";
import type { LiveChildAgentDirectory } from "../../agent/live-child-agent-directory.js";
import type { DaemonOperationGate } from "../../control/daemon-operation-gate.js";
import type { AdmitPromptResult, RunAdmissionService } from "../execution/run-admission-service.js";
import type { RunControlService } from "../execution/run-control-service.js";
import type { SessionOperationRunner } from "../session-operation-runner.js";
import type { SessionRunExecutorContext } from "../execution/session-run-executor.js";
import type { SessionPluginCapabilityService } from "../plugins/session-plugin-capability-service.js";
import type { ComputerPromptAuthorization } from "../../computer-tools/computer-tool.js";

export interface SessionInteractionSessions {
  get(sessionId: string): SessionRecord | undefined;
  listChildren(sessionId: string): SessionRecord[];
}

export interface SessionInteractionConversations {
  getInput(inputId: string): SessionInputRecord | undefined;
  listMessages(sessionId: string): SessionMessageRecord[];
  listMessageParts(sessionId: string): SessionMessagePartRecord[];
  appendEvent(input: AppendEventInput): unknown;
}

export interface SessionInteractionRuns {
  getRun(runId: string): SessionRunRecord | undefined;
  findRunByInput(inputId: string): SessionRunRecord | undefined;
  listRunsByInput(inputId: string): SessionRunRecord[];
  updateRun(runId: string, input: Partial<SessionRunRecord>): SessionRunRecord;
}

export interface SessionInteractionServiceContext {
  sessions: SessionInteractionSessions;
  conversations: SessionInteractionConversations;
  runs: SessionInteractionRuns;
  admission: Pick<RunAdmissionService, "preparePrompt" | "replaceLatestPrompt" | "replayInput">
    & Partial<Pick<RunAdmissionService, "withUserInputPreparation">>;
  control: Pick<RunControlService, "activeRunId" | "hasWork" | "interruptRun" | "interruptSession" | "interruptQueuedRun" | "prepareQueuedRunPromotion">;
  operationRunner: Pick<SessionOperationRunner, "run">;
  agentPool: Pick<AgentPool, "invalidateHistory" | "configured" | "warm">;
  liveChildren: Pick<LiveChildAgentDirectory, "has" | "send" | "interrupt">;
  operationGate: Pick<DaemonOperationGate, "enter">;
  resolveSkillCatalog?: SessionRunExecutorContext["resolveSkillCatalog"];
  pluginCapabilities?: Pick<SessionPluginCapabilityService, "admit"> & Partial<Pick<SessionPluginCapabilityService, "captureScope">>;
  authorizeComputerPrompt?(session: SessionRecord, connectionId: string): ComputerPromptAuthorization;
}

export interface EditLatestPromptInput {
  authorize?: () => void;
  assertPersonalMemorySource?(): void;
  interactiveChat?: true;
  outputSchema?: Record<string, unknown>;
  id: string;
  items: SessionUserInputItem[];
  attachments?: AdmitPromptAttachmentInput[];
  sourceMessageId: string;
  metadata?: Record<string, unknown>;
  traceId: string;
}

export interface ResumeRunInput {
  outputSchema?: Record<string, unknown>;
  id?: string;
  metadata?: Record<string, unknown>;
  traceId: string;
}

export interface PromoteQueuedPromptInput {
  queuedRunId: string;
  expectedActiveRunId: string;
}

export interface CancelQueuedPromptInput {
  queuedRunId: string;
}

export type ResumeRunResult = AdmitPromptResult & {
  source_run: SessionRunRecord;
};
