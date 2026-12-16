import { pluginAppHostBinding } from "./plugin-app-host-binding.js";
import type { HostedAgent, NodeAgentHost } from "@vykor/agent-runtime";
import type { Settings } from "@vykor/host-config";
import { isCommittedModelPart } from "@vykor/domain-contracts/sessions";
import { readSessionRuntimeConfig } from "../configuration/runtime-configuration.js";
import type { PluginAppSource } from "@vykor/domain-contracts/plugin-apps";
import type { SessionStore } from "@vykor/services";
import { SessionPluginAppService } from "./session-plugin-app-service.js";
import {
  PluginAppOperationService,
  verifiedAppAction,
  type PluginAppOperationOptions,
} from "./plugin-app-operation-service.js";
import { PluginAppOperationExecutor } from "./plugin-app-operation-executor.js";
import type { DaemonOperationGate } from "../../control/daemon-operation-gate.js";
import type { SessionEventPublisher } from "../transcript/session-event-publisher.js";
import { ApplicationError } from "../../../shared/application-error.js";
import { isRecord } from "../../support.js";
import { verifiedStaticAppResources } from "./plugin-app-static-resources.js";
import { PluginAppNotifications } from "./plugin-app-notifications.js";
import type { ProjectedToolAppOrigin } from "../../agent/tool-app-origin-projector.js";
import type { SessionMessagePartRecord, SessionRecord } from "@vykor/domain-contracts/sessions";
import {
  mcpToolResultToAppResult,
  nativeToolResultToAppResult,
} from "@vykor/agent-runtime";
import type { ToolResult } from "@vykor/agent-contracts";
import type { PluginLifecycleScope } from "./plugin-lifecycle.js";

type LiveHostedAgent = HostedAgent & { host: NonNullable<HostedAgent["host"]> };

/** All App capabilities come from the session Agent's verified backend and lease table. */
export function assemblePluginApps(
  options: Omit<PluginAppOperationOptions, "apps" | "execute"> & {
    store: SessionStore;
    acquireSessionForRun(id: string, runId: string): Promise<{ release(): void }>;
    getHostedSession(id: string): Promise<HostedAgent | undefined>;
    peekHost(id: string, touch?: boolean): NodeAgentHost | undefined;
    operationGate: DaemonOperationGate;
    events: SessionEventPublisher;
    settings(cwd: string): Promise<Settings | undefined>;
    waitForRuns(ids: string[]): Promise<void>;
  },
) {
  const notifications = new PluginAppNotifications();
  const mutations = new Set<PluginLifecycleScope>();
  const replacementRevisions = new Map<string, number>();
  const matches = (
    scope: PluginLifecycleScope,
    sessionId: string,
    pluginId?: string,
  ) => {
    const session = options.store.sessions.get(sessionId);
    if (!session) return false;
    if (scope.kind === "global") return !scope.pluginId || scope.pluginId === pluginId;
    if (scope.kind === "session") return scope.sessionId === sessionId;
    return scope.cwd === session.cwd;
  };
  const blocked = (sessionId: string, pluginId?: string) =>
    [...mutations].some((scope) => matches(scope, sessionId, pluginId));
  const acquire = async (id: string): Promise<LiveHostedAgent> => {
    const session = options.store.sessions.get(id);
    if (!session) throw new ApplicationError(404, "会话不存在");
    const lease = options.operationGate.enter({ sessionId: id, cwd: session.cwd });
    try {
      const { agent, host } = await options.acquireSession(id);
      if (!host) throw new Error("plugin_app_runtime_unavailable");
      return { agent, host };
    } finally {
      lease.release();
    }
  };
  const hostFor = (sessionId: string) => options.peekHost(sessionId)?.plugins.pluginApps;
  const revoke = (source: PluginAppSource) => hostFor(source.sessionId)?.revoke({
    sessionId: source.sessionId, instanceId: source.appId,
  });
  const resolveToolResult = async (
    session: SessionRecord,
    part: SessionMessagePartRecord,
  ) => {
    if (!isCommittedModelPart(part)) return;
    const origin = part.metadata.pluginAppSource as ProjectedToolAppOrigin & {
      sessionId: string;
      runId: string;
      sourcePartId: string;
      toolUseId: string;
    };
    if (!isRecord(origin)) return;
    const message = options.store.conversations
      .listMessages(session.id)
      .find((item) => item.id === part.messageId);
    const run = message?.runId && options.store.runs.getRun(message.runId);
    if (
      !run ||
      run.sessionId !== session.id ||
      origin.sessionId !== session.id ||
      origin.runId !== run.id ||
      origin.sourcePartId !== part.id ||
      origin.toolUseId !== part.toolUseId ||
      (origin.sourceToolName ?? origin.toolName) !== part.toolName ||
      part.status !== "completed" ||
      part.isError ||
      !part.output ||
      typeof part.output !== "object" ||
      !("executionState" in part.output) ||
      part.output.executionState !== "completed"
    )
      return;
    const descriptor = await (
      await acquire(session.id)
    ).host!.plugins.pluginApps.resolveOrigin(origin);
    if (!descriptor) return;
    const args = (origin.sourceToolName === "McpToolCall" ? part.input?.args : part.input) ?? {};
    if (!isRecord(args)) return;
    return { descriptor, resourceUri: origin.resourceUri, arguments: args };
  };
  const apps = new SessionPluginAppService({
    store: options.store,
    resolveToolResult,
    catalogue: {
      list: async (session) => {
        const settings = await options.settings(session.cwd);
        if (
          blocked(session.id) ||
          settings?.plugins?.enabled === false ||
          settings?.plugins?.uiEnabled === false ||
          readSessionRuntimeConfig(session).pluginsEnabled === false
        )
          return [];
        return (await acquire(session.id)).host!.plugins.pluginApps.list();
      },
    },
    leaseAuthority: {
      issue: (app, generation) => {
        const host = hostFor(app.sessionId);
        if (!host || blocked(app.sessionId, app.pluginId))
          throw new Error("plugin_app_runtime_unavailable");
        return host.issue(pluginAppHostBinding(app), generation);
      },
      validate: (app, lease, generation) =>
        !blocked(app.sessionId, app.pluginId) &&
        hostFor(app.sessionId)?.validate(pluginAppHostBinding(app), lease, generation) === true,
      revoke,
      clear: () => {
        for (const id of new Set(options.store.pluginApps.list().map(app => app.sessionId))) hostFor(id)?.clear();
      },
    },
    resolveCurrent: async (session, app, opening) => {
      const unavailable = {
        enabled: false,
        renderApproved: false,
        invokeApproved: false,
        snapshot: "missing" as const,
        resourceAvailable: false,
        toolsAvailable: false,
        isCurrent: () => false,
      };
      if (app.status !== "open") return unavailable;
      const appIsOpen = () => options.store.pluginApps.get(app.id)?.status === "open";
      const revision = replacementRevisions.get(app.pluginId);
      const sameInstallation = () => replacementRevisions.get(app.pluginId) === revision;
      const canInspect = () => (opening || appIsOpen()) && sameInstallation() && !blocked(session.id, app.pluginId);
      const settings = await options.settings(session.cwd);
      if (
        session.status !== "closing" &&
        session.status !== "archived" &&
        canInspect() &&
        settings?.plugins?.enabled !== false &&
        settings?.plugins?.uiEnabled !== false &&
        readSessionRuntimeConfig(session).pluginsEnabled !== false
      ) {
        const readLiveFacts = async (host: NodeAgentHost) => {
          if (!canInspect()) return;
          const facts = await host.plugins.pluginApps.refresh(pluginAppHostBinding(app));
          if (facts.resourceAvailable && canInspect() && options.peekHost(session.id) === host) return {
            ...facts,
            isCurrent: () => appIsOpen() && sameInstallation() && options.peekHost(session.id) === host && facts.isCurrent(),
          };
        };
        try {
          const warm = options.peekHost(session.id, true);
          const live = warm && await readLiveFacts(warm);
          if (live) return live;
          // A failed install publication can leave the original backend stopped and waiting for refresh.
          if (canInspect()) {
            const refreshed = await readLiveFacts((await acquire(session.id)).host);
            if (refreshed) return refreshed;
          }
        } catch {
          /* exact static resources may still be readable */
        }
        const staticResources = await verifiedStaticAppResources(session, app);
        if (staticResources && canInspect())
          return {
            enabled: true,
            renderApproved: true,
            invokeApproved: false,
            snapshot: "valid",
            resourceAvailable: true,
            toolsAvailable: false,
            surface: staticResources.surface,
            isCurrent: () => false,
          };
      }
      return unavailable;
    },
    readExecutionState: (run, app) => {
      const action = verifiedAppAction(run, app);
      if (!action || action.executionState !== "completed")
        return action?.executionState;
      const part = options.store.conversations
        .listMessageParts(run.sessionId)
        .find((p) => p.id === action.toolUseId);
      const message =
        part &&
        options.store.conversations
          .listMessages(run.sessionId)
          .find((m) => m.id === part.messageId);
      return message?.runId === run.id &&
        part?.output &&
        typeof part.output === "object" &&
        (part.output as { executionState?: string }).executionState ===
          "completed"
        ? "completed"
        : undefined;
    },
    listTools: (app, lease) =>
      hostFor(app.sessionId)?.listTools(pluginAppHostBinding(app), lease) ?? [],
  });
  let executor: PluginAppOperationExecutor;
  const actions = new PluginAppOperationService({
    ...options,
    apps,
    acquireSession: async (id) => await options.getHostedSession(id) ?? await acquire(id),
    assertAvailable: (source) => {
      if (
        blocked(
          source.sessionId,
          options.store.pluginApps.get(source.appId)?.pluginId,
        )
      )
        throw new ApplicationError(409, "插件正在更新");
    },
    execute: (id, request, context) => executor.execute(id, request, context),
  });
  executor = new PluginAppOperationExecutor({
    store: options.store,
    service: actions,
    acquireSessionForRun: options.acquireSessionForRun,
    operationGate: options.operationGate,
    events: options.events,
  });
  const resources = async (
    source: PluginAppSource,
    lease?: { token: string; backendGeneration: string },
  ) => {
    const { app, facts } = await apps.assertCanReadResource(source);
    const port =
      facts.backendGeneration && lease
        ? hostFor(app.sessionId)?.resource(
            pluginAppHostBinding(app),
            lease,
          )
        : await verifiedStaticAppResources(
            options.store.sessions.get(source.sessionId)!,
            app,
          );
    if (!port) throw new ApplicationError(409, "应用资源不可用");
    const after = async <T>(work: Promise<T>): Promise<T> => {
      const result = await work;
      const latest = await apps.assertCanReadResource(source);
      if (
        facts.backendGeneration &&
        (!lease ||
          !hostFor(latest.app.sessionId)?.validate(pluginAppHostBinding(latest.app), lease, facts.backendGeneration))
      )
        throw new ApplicationError(409, "应用运行凭证已失效");
      return result;
    };
    return {
      subscribeResource: async (
        uri: string,
        listener: () => void,
        signal: AbortSignal,
      ) => {
        if (
          !("supportsSubscriptions" in port) ||
          !port.supportsSubscriptions ||
          !port.subscribeResource ||
          !lease ||
          !facts.backendGeneration
        )
          return () => {};
        const generation = facts.backendGeneration;
        const current = () => {
          const latest = options.store.pluginApps.get(app.id);
          return (
            !!latest &&
            !blocked(source.sessionId, app.pluginId) &&
            hostFor(latest.sessionId)?.validate(pluginAppHostBinding(latest), lease, generation) ===
              true
          );
        };
        // Only a resource successfully read through this exact authorized port can be watched.
        await after(port.readResource(uri, signal));
        const stop = await port.subscribeResource(
          uri,
          () => {
            if (current()) listener();
          },
          signal,
        );
        if (signal.aborted || !current()) {
          stop();
          throw new ApplicationError(409, "应用运行凭证已失效");
        }
        return stop;
      },
      readResource: (uri: string, signal?: AbortSignal) =>
        after(port.readResource(uri, signal)),
      listResources: (cursor?: string, signal?: AbortSignal) =>
        after(port.listResources(cursor, signal)),
      listResourceTemplates: (cursor?: string, signal?: AbortSignal) =>
        after(port.listResourceTemplates(cursor, signal)),
    };
  };
  const scopeApps = (scope: PluginLifecycleScope) => options.store.pluginApps.list()
    .filter(app => matches(scope, app.sessionId, app.pluginId));
  const activeRunsInScope = (scope: PluginLifecycleScope): ReadonlySet<string> => {
    const runIds = new Set<string>();
    for (const app of scopeApps(scope)) {
      const runId = options.engine.runtimeBridge.activeRunId(app.sessionId);
      const run = runId && options.store.runs.getRun(runId);
      if (run && verifiedAppAction(run, app)) runIds.add(run.id);
    }
    return runIds;
  };
  const revokeScope = async (scope: PluginLifecycleScope, drainRuns: ReadonlySet<string>) => {
    const owned = { ...scope };
    mutations.add(owned);
    try {
      const checkpoint = options.events.checkpoint();
      const interrupted: string[] = [];
      options.store.transaction(() => {
        for (const app of scopeApps(scope)) {
          apps.invalidateLease({ sessionId: app.sessionId, appId: app.id });
          const runId = app.activeActionRunId;
          if (runId && drainRuns.has(runId)) {
            interrupted.push(runId);
            options.interrupt(app.sessionId, runId);
          }
        }
      });
      options.events.publishSince(checkpoint);
      if (drainRuns.size) await options.waitForRuns([...drainRuns]);
      const before = options.events.checkpoint();
      for (const id of interrupted)
        actions.settle(
          id,
          "interrupted",
          undefined,
          "plugin_app_lifecycle_changed",
        );
      options.events.publishSince(before);
      return () => { mutations.delete(owned); };
    } catch (error) {
      mutations.delete(owned);
      throw error;
    }
  };
  const initialResult = async (
    source: PluginAppSource,
    lease: { token: string; backendGeneration: string },
    sourcePartId: string,
  ) => {
    const { app, facts } = await apps.assertCanReadResource(source);
    if (
      !facts.backendGeneration ||
      !hostFor(app.sessionId)?.validate(pluginAppHostBinding(app), lease, facts.backendGeneration)
    )
      throw new ApplicationError(409, "应用凭证失效");
    const part = options.store.conversations
      .listMessageParts(source.sessionId)
      .find((item) => item.id === sourcePartId);
    const origin =
      part &&
      (await resolveToolResult(
        options.store.sessions.get(source.sessionId)!,
        part,
      ));
    if (
      !part ||
      !origin ||
      origin.descriptor.pluginId !== app.pluginId ||
      origin.descriptor.pluginVersion !== app.pluginVersion ||
      origin.descriptor.pluginDigest !== app.pluginDigest ||
      origin.descriptor.definitionDigest !== app.definitionDigest ||
      origin.descriptor.backendId !== app.backendId ||
      origin.descriptor.backendKind !== app.backendKind ||
      origin.resourceUri !== app.resourceUri ||
      app.origin.kind !== "surface" ||
      !facts.surface ||
      facts.surface.id !== app.origin.surfaceId
    )
      throw new ApplicationError(409, "工具结果来源不符");
    const result =
      app.backendKind === "mcp-server"
        ? mcpToolResultToAppResult(part.output as ToolResult)
        : nativeToolResultToAppResult(part.output as ToolResult);
    if (
      !hostFor(app.sessionId)?.validate(pluginAppHostBinding(app), lease, facts.backendGeneration)
    )
      throw new ApplicationError(409, "应用凭证失效");
    return { arguments: origin.arguments, ...result };
  };
  return {
    apps,
    actions,
    resources,
    notifications,
    initialResult,
    /** Fence old reads and prevent the target App from renewing leases until replacement finishes. */
    revokePluginLeases(pluginId: string): () => void {
      const scope: PluginLifecycleScope = { kind: "global", pluginId };
      mutations.add(scope);
      replacementRevisions.set(pluginId, (replacementRevisions.get(pluginId) ?? 0) + 1);
      try {
        for (const app of options.store.pluginApps.list())
          if (app.pluginId === pluginId) revoke({ sessionId: app.sessionId, appId: app.id });
      } catch (error) {
        mutations.delete(scope);
        throw error;
      }
      return () => { mutations.delete(scope); };
    },
    activeRunsInScope,
    revokeScope,
    mutate: <T>(sessionId: string, work: () => Promise<T>) =>
      options.operations.run(sessionId, work),
  };
}
