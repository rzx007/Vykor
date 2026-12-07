import { discoverVykorExtensions, type RunCapabilityView } from "@vykor/agent-runtime";
import type { Settings } from "@vykor/host-config";
import type { SessionRecord } from "@vykor/domain-contracts/sessions";
import type { SessionUserInputItem } from "@vykor/domain-contracts/inputs";
import type { SessionStore } from "@vykor/services";

import type { AttachmentService } from "../../attachments/attachment-service.js";
import { AttachmentCapabilityRouter } from "../../attachments/routing/attachment-capability-router.js";
import { resolveSessionAttachmentCapabilities } from "../../attachments/routing/attachment-capabilities.js";
import { conversationContextCatalog } from "../transcript/session-conversation-context.js";
import { capturedSessionSkillCatalog, materializeSessionInput } from "../interactions/session-input-materializer.js";
import { SessionRunExecutor, type SessionRunExecutorContext } from "./session-run-executor.js";
import { readDaemonAgentLocalWorkspace } from "../../../daemon/daemon-agent.js";

export interface SessionRunExecutorAssemblyOptions extends Omit<SessionRunExecutorContext,
  "data" | "attachments" | "resolveSkillCatalog" | "routeAttachments" | "resolveCapabilities"
> {
  store: Pick<SessionStore,
    "attachments" | "conversations" | "conversationTransactions" |
    "permissions" | "runs" | "sessions" | "transaction"
  >;
  attachmentService: Pick<AttachmentService, "resolveReadyContentPath" | "readReadyText">;
  readRunCapabilityView(sessionId: string, runId: string): RunCapabilityView | undefined;
  activeRunStartedWithoutCapture(sessionId: string, runId: string): boolean;
  resolveSessionSettings(cwd: string): Promise<Settings | undefined>;
}

export function assembleSessionRunExecutor(options: SessionRunExecutorAssemblyOptions): {
  executor: SessionRunExecutor;
  materializeSteerInput(sessionId: string, items: readonly SessionUserInputItem[], runId: string): Promise<string | undefined>;
} {
  const attachmentRouter = new AttachmentCapabilityRouter({
    resolveReadyContentPath: (assetId) => options.attachmentService.resolveReadyContentPath(assetId),
    readReadyText: (assetId, readOptions) => options.attachmentService.readReadyText(assetId, readOptions),
  });
  const resolveSkillCatalog = async (session: SessionRecord) => {
    const settings = await options.resolveSessionSettings(session.cwd);
    if (!settings) throw new Error("session_input_skill_catalog_unavailable");
    return (await discoverVykorExtensions(session.cwd, settings)).skillRegistry;
  };
  const resolveAutoReviewMode =
    options.resolveAutoReviewMode ??
    (async (cwd: string) => (await options.resolveSessionSettings(cwd))?.autoReview?.mode ?? "off");
  const materializeSteerInput = async (sessionId: string, items: readonly SessionUserInputItem[], runId: string) => {
    const session = options.store.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const run = options.store.runs.getRun(runId);
    if (run?.sessionId !== sessionId || run.status !== "running") return;
    const view = options.readRunCapabilityView(sessionId, runId);
    if (!view && !options.activeRunStartedWithoutCapture(sessionId, runId)) return;
    const catalog = view ? capturedSessionSkillCatalog(view) : await resolveSkillCatalog(session);
    return materializeSessionInput(items, catalog, conversationContextCatalog({
      getSession: (id) => options.store.sessions.get(id),
      listMessages: (id) => options.store.conversations.listMessages(id),
      listMessageParts: (id) => options.store.conversations.listMessageParts(id),
    }, sessionId), view).instruction;
  };
  const executor = new SessionRunExecutor({
    ...options,
    data: options.store,
    attachments: options.store.attachments,
    resolveSkillCatalog,
    resolveAutoReviewMode,
    resolveLocalExecutionCwd: options.resolveLocalExecutionCwd ?? readDaemonAgentLocalWorkspace,
    routeAttachments: (input) => attachmentRouter.route(input),
    resolveCapabilities: async (session) => {
      const settings = await options.resolveSessionSettings(session.cwd);
      return resolveSessionAttachmentCapabilities(session, settings);
    },
  });
  return { executor, materializeSteerInput };
}
