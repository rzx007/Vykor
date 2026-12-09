import { NodeRunCatalogue } from "../capabilities/node-run-catalogue.js";
import type { AgentEffects } from "@vykor/agent-contracts";
import { WorkflowHostDirectory } from "../workflow/workflow-host-directory.js";
import type { WorkflowHost } from "../workflow/workflow-host.js";
import {
  createTeamRegistry,
  type TeamRegistry,
} from "@vykor/coordinator/teams";
import { ExecutionRuntimeOwner } from "@vykor/execution-node";
import { cleanupAfterInitializationFailure } from "../runtime/cleanup-stack.js";

import {
  createAssembledAgent,
  type DefaultNodeAgent,
  type VykorAgentOptions,
} from "./agent.js";
import { composeVykorAgent, type AgentIdentity } from "./agent-composition.js";
import { AgentChildRegistry } from "../../kernel/children/child-agent.js";
import { AgentEventBus } from "../../kernel/event-source.js";
import {
  createDefaultNodeTerminal,
  resolveDefaultNodeTerminal,
} from "../environment/default-node-terminal.js";

export interface DefaultNodeAgentOptions extends VykorAgentOptions {
  /** Borrowed from the embedding host; standalone agents create and close their own owner. */
  executionOwner?: ExecutionRuntimeOwner;
  workflowHost?: WorkflowHost;
}

interface InternalAgentOptions {
  runCatalogue: NodeRunCatalogue;
  workflowHosts: WorkflowHostDirectory;
  ownsWorkflowHosts?: boolean;
  teams: TeamRegistry;
  executionOwner: ExecutionRuntimeOwner;
  ownsExecutionOwner?: boolean;
  eventBus: AgentEventBus;
  childDirectory: AgentChildRegistry;
  identity?: AgentIdentity;
}

/**
 * 按本机配置组装默认 Node Agent。根 Agent 拥有默认资源，子 Agent 借用共享资源。
 * `runMessage` 等待运行结果，`submitMessage` 返回可控制本次运行的句柄。
 * `close` 释放实例拥有的资源。
 */
export async function createDefaultNodeAgent(
  options: DefaultNodeAgentOptions = {},
): Promise<DefaultNodeAgent> {
  return await createNodeAgentForSession(options, {
    eventBus: new AgentEventBus(options.onEvent),
    runCatalogue: new NodeRunCatalogue(),
    workflowHosts: new WorkflowHostDirectory(options.workflowHost),
    ownsWorkflowHosts: true,
    teams: createTeamRegistry(),
    executionOwner: options.executionOwner ?? new ExecutionRuntimeOwner(),
    ownsExecutionOwner: !options.executionOwner,
    childDirectory: new AgentChildRegistry(),
  });
}

async function createNodeAgentForSession(
  options: VykorAgentOptions,
  internal: InternalAgentOptions,
): Promise<DefaultNodeAgent> {
  let getApprovalMode = () => options.approvalMode;
  const requestPermission: AgentEffects["requestPermission"] = options.effects?.requestPermission
    ?? (async () => ({ status: "denied", reason: "No permission effect configured" }));
  const effects: AgentEffects = {
    requestPermission: (request, context) => requestPermission(request, { ...context, approvalMode: getApprovalMode() }),
    ...(options.effects?.askUserPrompt
      ? { askUserPrompt: options.effects.askUserPrompt }
      : {}),
  };
  const composition = await composeVykorAgent(options, {
    ...internal,
    resolveDefaultTerminal: ({ override, cwd, sessionId }) =>
      resolveDefaultNodeTerminal({
        override, cwd, sessionId,
        createLocal: () => createDefaultNodeTerminal({ cwd, sessionId }),
      }),
    createAgent: (childOptions, identity) =>
      createNodeAgentForSession({ ...childOptions, pendingPluginIds: options.pendingPluginIds,
        isPluginMaintenancePending: options.isPluginMaintenancePending }, {
        runCatalogue: internal.runCatalogue,
        eventBus: internal.eventBus,
        workflowHosts: internal.workflowHosts,
        teams: internal.teams,
        executionOwner: internal.executionOwner,
        childDirectory: internal.childDirectory,
        identity,
      }),
  });
  getApprovalMode = composition.runtime.getApprovalMode ?? getApprovalMode;
  try {
    return createAssembledAgent({
      ...composition,
      eventBus: internal.eventBus,
      effects,
      identity: internal.identity,
      childDirectory: internal.childDirectory,
      onRunCapabilities: options.onRunCapabilities,
      modelAttempts: options.modelAttempts,
      bindToolDispatch: options.bindToolDispatch,
      outputContract: options.outputContract,
      toolResults: options.toolResults,
    });
  } catch (error) {
    return cleanupAfterInitializationFailure(composition.cleanup, error);
  }
}
