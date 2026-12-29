import type { ExecutionRuntimeOwner } from "@vykor/execution-node";
import { createSessionPluginUiHistoryRoutes } from "./routes/session-plugin-ui-history.js";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";

import { SessionStore } from "@vykor/services";
import { normalizeApprovalMode, type Settings } from "@vykor/host-config";
import { getDataRoot, getWorkspacesDir, isHiddenManagedProjectPath } from "@vykor/host-config/paths";
import type { ChannelConfigStore } from "@vykor/auth";
import { DESKTOP_DOCUMENT_HEADER, DESKTOP_SESSION_ORIGIN, SESSION_ACCESS_TOKEN_PATTERN, type AttachmentLimits } from "@vykor/protocol";
import { isDesktopExtensionReadPath, isSessionReadPath, SessionAccess, SessionAccessDenied, sessionWriteOperation } from "./control/session-access.js";
import { createAuxiliarySessionRoutes } from "./routes/auxiliary-sessions.js";
import { ordinaryPromptRoute } from "./routes/ordinary-prompt.js";
import { ordinaryAppContexts } from "./routes/ordinary-app-context.js";
import { ordinarySessionCreation } from "./routes/ordinary-session-creation.js";
import { createOrdinarySessionOperationsRoutes } from "./routes/ordinary-session-operations.js";

import type { CommandCatalogProvider } from "../commands/commands.js";
import type { DurableAgentApplication } from "../application/daemon-application.js";
import { createExclusivePluginLifecycle } from "../application/session/plugins/plugin-lifecycle.js";
import type { AttachmentService } from "../application/attachments/attachment-service.js";
import type { BrowserHost } from "../application/browser-tools/browser-host.js";
import { DesktopBrowserBridge } from "../application/browser-tools/browser-bridge.js";
import { DesktopComputerBridge } from "../application/computer-tools/computer-bridge.js";
import { captureComputerApproval } from "../application/computer-tools/computer-approval.js";
import { sessionProjectSkillRoot, sessionSettingsRoot } from "../runtime/session-settings-root.js";
import { createDefaultNodeApplication } from "../application/default-node-application.js";
import type { CreateDaemonAgent } from "../daemon/daemon-agent.js";
import type {
  AgentPersonaService,
  AuthService,
  ContextService,
  DreamService,
  GitService,
  HooksService,
  MemoryService,
  ModelService,
  OutputStyleService,
  PluginService,
  ProfileService,
  ProjectInitService,
  ProviderService,
  SettingsService,
  SkillService,
} from "../application/settings-api.js";
import { createSkillManagementService } from "../application/skills/skill-management-service.js";
import {
  TRACE_ID_HEADER,
  writeStructuredLog,
  type ObservabilityEvent,
  type StructuredLogger,
} from "../shared/observability.js";
import {
  CORS_HEADERS,
  CORS_EXPOSE_HEADERS,
  CORS_METHODS,
  applicationErrorResponse,
  errorResponse,
  jsonResponse,
  normalizeAllowedOrigins,
  protocolValidationErrorResponse,
  readJson,
  type JsonRecord,
  type VykorServerHealth,
} from "./support.js";
import { createAuthRoutes } from "./routes/auth.js";
import { createAttachmentRoutes, createSessionAttachmentRoutes, ordinaryAttachmentDrafts } from "./routes/attachment.js";
import { createBackgroundShellRoutes } from "./routes/background-shell.js";
import { createBrowserHostRoutes } from "./routes/browser-host.js";
import { createComputerHostRoutes } from "./routes/computer-host.js";
import { createChannelRoutes } from "./routes/channel.js";
import { createChannelControlRoutes } from "./routes/channel-control.js";
import { createScheduleRoutes, scheduleActivity, type ScheduleScope } from "./routes/schedules.js";
import { createEnvironmentSettingsRoutes } from "./routes/environment-settings.js";
import { createPersonalizationSettingsRoutes } from "./routes/personalization-settings.js";
import { createPersonalTextRoutes } from "./routes/personal-text.js";
import { createRetiredNotesRoutes } from "./routes/notes.js";
import { HttpEventHub } from "./routes/events.js";
import { scopedSessionActivity } from "./routes/session-activity.js";
import { createGitRoutes } from "./routes/git.js";
import { GitReviewService } from "../application/default-services/projects/git-review-service.js";
import { readWorkspaceGitEnvironment, runWorkspaceGit, scopedWorkspaceGit } from "../application/projects/workspace-git.js";
import { relative } from "node:path";
import { wslPathToHostPath } from "@vykor/sandbox";
import { createJobRoutes } from "./routes/job.js";
import { createMcpRoutes } from "./routes/mcp.js";
import { createMcpConfigurationRoutes } from "./routes/mcp-configuration.js";
import { McpConfigApplicationService } from "../application/mcp/mcp-config-application-service.js";
import { createMemoryRoutes } from "./routes/memory.js";
import { createFactsRoutes } from "./routes/facts.js";
import { createPermissionRoutes } from "./routes/permission.js";
import { createProjectRoutes } from "./routes/project.js";
import { createProjectGitSettingsRoutes } from "./routes/project-git-settings.js";
import { ApplicationError } from "../shared/application-error.js";
import { createTaskWorktreeRoutes } from "./routes/task-worktrees.js";
import { admitComputerPrompt, createRunExecutionRoutes } from "./routes/run-execution.js";
import { pluginPageRoutes } from "./plugin-pages.js";
import type { DaemonApplicationOptions } from "../application/daemon-application.js";
import { createServiceRoutes } from "./routes/service.js";
import { createSessionRoutes } from "./routes/session.js";
import { createSessionGoalRoutes } from "./routes/session-goal.js";
import { createSessionFileRoutes } from "./routes/session-files.js";
import { createSessionUtilityRoutes } from "./routes/session-utility.js";
import { createSystemRoutes } from "./routes/system.js";
import { createMaintenanceRoutes } from "./routes/maintenance.js";
import { RequestTraceRegistry } from "./control/request-trace-registry.js";
import {
  createTerminalRoutes,
  TerminalHttpEventHub,
} from "./routes/terminal.js";
import type { DaemonTerminalService } from "../terminal/index.js";
import type { DaemonJobService } from "../jobs/index.js";
import { protocolMiddleware } from "./protocol-middleware.js";

export interface VykorServerServices {
  commandCatalog?: CommandCatalogProvider;
  settings?: SettingsService;
  provider?: ProviderService;
  model?: ModelService;
  memory?: MemoryService;
  auth?: AuthService;
  context?: ContextService;
  dream?: DreamService;
  profile?: ProfileService;
  outputStyle?: OutputStyleService;
  projectInit?: ProjectInitService;
  plugin?: PluginService;
  agentPersona?: AgentPersonaService;
  hooks?: HooksService;
  git?: GitService;
  skill?: SkillService;
}

export interface VykorServerOptions {
  executionOwner?: ExecutionRuntimeOwner;
  host?: string;
  port?: number;
  token?: string;
  hostToken?: string;
  /** Exact browser origins permitted to call this daemon. Empty means native/same-origin clients only. */
  allowedOrigins?: string[];
  store?: SessionStore;
  storePath?: string;
  storeFileMustExist?: boolean;
  attachmentRoot?: string;
  attachmentLimits?: Partial<AttachmentLimits>;
  attachments?: AttachmentService;
  /** 已组装好的应用。传入后，HTTP Server 默认不负责关闭它。 */
  application?: DurableAgentApplication;
  /** 仅在传入 application 时生效；明确让 HTTP Server 随自身一起关闭应用。 */
  closeApplication?: boolean;
  pluginKernel?: DaemonApplicationOptions["pluginKernel"];
  settings?: Settings;
  getSettings?: () => Settings;
  getSettingsForCwd?: (cwd: string) => Promise<Settings>;
  executionSurface?: "desktop_managed" | "cli_advanced";
  outsideProjectWorkspaceRoot?: string;
  /** Complete channel workspace root; otherwise explicit outsideProjectWorkspaceRoot uses channels/. */
  channelsWorkspaceRoot?: string;
  /** 生产 daemon 注入渠道配置 store；不提供时不启用渠道运行时（测试/嵌入式无渠道）。 */
  channelConfigStore?: ChannelConfigStore;
  /** Test/embedding seam. Production daemon creation uses createDefaultNodeAgent directly. */
  createAgent?: CreateDaemonAgent;
  /** Optional browser capability supplied by a trusted embedding host. */
  browserHost?: BrowserHost;
  /** Enable the private browser-host route for a registered, token-protected local daemon. */
  enableDesktopBrowser?: boolean;
  /** Independent in-memory credential from the Desktop on-demand startup channel. */
  desktopComputerToken?: string;
  /** Allow BrowserDeveloper for a trusted host that implements executeDeveloper. Defaults to false. */
  enableBrowserDeveloper?: boolean;
  deferBackgroundActivation?: boolean;
  prepareEventStorage?: boolean;
  services?: VykorServerServices;
  version?: string;
  logger?: StructuredLogger;
}

export type {
  VykorRuntimeSnapshot,
  VykorServerHealth,
} from "./support.js";

export interface ListenResult {
  host: string;
  port: number;
  url: string;
}

type Listener = ReturnType<typeof serve>;

export class VykorHttpServer {
  readonly app: Hono;
  readonly store: SessionStore;
  readonly token?: string;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly services: VykorServerServices;
  private readonly version?: string;
  private readonly logger: StructuredLogger;
  private readonly maintenanceLogs: Array<ObservabilityEvent & { timestamp: string }> = [];
  private readonly eventHub: HttpEventHub;
  readonly application: DurableAgentApplication;
  private readonly ownsApplication: boolean;
  private readonly terminals: DaemonTerminalService;
  private readonly jobs: DaemonJobService;
  private readonly terminalEvents: TerminalHttpEventHub;
  private readonly requestTraces = new RequestTraceRegistry();
  private readonly hostToken?: string;
  private localListener = false;
  private readonly pageLifetime = new AbortController();
  private readonly browserBridge?: DesktopBrowserBridge;
  private readonly computerBridge?: DesktopComputerBridge;
  private browserBridgeListening = false;
  private computerBridgeListening = false;
  private listener?: Listener;
  private listenResult?: ListenResult;
  private closePromise?: Promise<void>;
  private sessionAccess?: SessionAccess;
  private restartPreparedHealth?: VykorServerHealth & { ready: false; accepting: false; restartPrepared: true };

  constructor(options: VykorServerOptions = {}) {
    this.app = new Hono();
    if (options.token && SESSION_ACCESS_TOKEN_PATTERN.test(options.token))
      throw new Error("This instance token uses the reserved ordinary session credential format");
    this.token = options.token;
    if (options.hostToken !== this.token) this.hostToken = options.hostToken;
    if (options.enableDesktopBrowser && this.token && !options.application && !options.browserHost) {
      this.browserBridge = new DesktopBrowserBridge();
    }
    const computerToken = options.desktopComputerToken;
    if (this.token && computerToken && computerToken !== this.token && /^[a-f0-9]{64}$/.test(computerToken)
      && !options.application) {
      this.computerBridge = new DesktopComputerBridge(run => captureComputerApproval(
        this.store, this.application.permissions, run, async session =>
          await options.getSettingsForCwd?.(sessionSettingsRoot(session))
            ?? options.getSettings?.() ?? options.settings,
      ));
    }
    this.allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins ?? []);
    this.services = options.services ?? {};
    this.version = options.version;
    this.logger = options.logger ?? writeStructuredLog;
    this.application =
      options.application ??
      createDefaultNodeApplication({
        executionOwner: options.executionOwner,
        store: options.store,
        storePath: options.storePath,
        storeFileMustExist: options.storeFileMustExist,
        attachmentRoot: options.attachmentRoot,
        attachmentLimits: options.attachmentLimits,
        attachments: options.attachments,
        ownsStore: true,
        pluginKernel: options.pluginKernel,
        settings: options.settings,
        getSettings: options.getSettings,
        getSettingsForCwd: options.getSettingsForCwd,
        executionSurface: options.executionSurface,
        outsideProjectWorkspaceRoot: options.outsideProjectWorkspaceRoot,
        channelsWorkspaceRoot: options.channelsWorkspaceRoot,
        deferBackgroundActivation: options.deferBackgroundActivation,
        prepareEventStorage: options.prepareEventStorage,
        createAgent: options.createAgent,
        browserHost: options.browserHost ?? this.browserBridge,
        enableBrowserDeveloper: options.enableBrowserDeveloper,
        computerBridge: this.computerBridge,
        ...(options.channelConfigStore
          ? { channelConfigStore: options.channelConfigStore }
          : {}),
        log: (event) => this.log(event),
      });
    this.ownsApplication = options.application
      ? (options.closeApplication ?? false)
      : true;
    this.store = this.application.store;
    this.terminals = this.application.terminals;
    this.jobs = this.application.jobs;
    this.eventHub = new HttpEventHub(this.application.events);
    this.terminalEvents = new TerminalHttpEventHub(this.terminals);
    this.mountRoutes(computerToken, options.outsideProjectWorkspaceRoot ?? getWorkspacesDir(), async (cwd) => {
      if (cwd && options.getSettingsForCwd) return { ...await options.getSettingsForCwd(cwd) };
      return await this.services.settings?.get() ?? { ...(options.getSettings?.() ?? options.settings) };
    }, options.executionSurface === "cli_advanced");
  }

  get url(): string | undefined {
    return this.listenResult?.url;
  }

  async listen(
    options: Pick<VykorServerOptions, "host" | "port"> = {},
  ): Promise<ListenResult> {
    await this.application.ready();
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 0;
    return await new Promise<ListenResult>((resolve, reject) => {
      const listener = serve(
        {
          fetch: this.app.fetch,
          hostname: host,
          port,
        },
        (info) => {
          this.listener = listener;
          const loopback = info.address === "127.0.0.1" || info.address === "::1";
          this.localListener = loopback;
          this.browserBridgeListening = Boolean(this.browserBridge) && loopback;
          this.computerBridgeListening = Boolean(this.computerBridge) && loopback;
          this.listenResult = {
            host,
            port: info.port,
            url: `http://${host.includes(":") ? `[${host}]` : host}:${info.port}`,
          };
          resolve(this.listenResult);
        },
      );
      listener.once("error", reject);
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const closing = this.closeWork();
    this.closePromise = closing;
    return closing;
  }

  private async closeWork(): Promise<void> {
    this.closeDesktopBridges();
    const failures: unknown[] = [];
    try {
      await this.sessionAccess?.dispose();
    } catch (error) {
      failures.push(error);
    }
    const shutdown = this.ownsApplication
      ? this.application.close()
      : Promise.resolve();
    try {
      this.eventHub.closeClients();
    } catch (error) {
      failures.push(error);
    }
    try {
      this.terminalEvents.closeClients();
    } catch (error) {
      failures.push(error);
    }
    const listener = this.listener;
    this.listener = undefined;
    const listenerClosed = listener
      ? new Promise<void>((resolve, reject) => {
          listener.close((error?: Error) => {
            if (error) reject(error);
            else resolve();
          });
        })
      : Promise.resolve();
    const settled = await Promise.allSettled([shutdown, listenerClosed]);
    for (const result of settled) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    throwFailures(failures, "Vykor server shutdown failed");
  }

  private mountRoutes(
    computerToken: string | undefined,
    outsideRoot: string,
    resolveRuntimeSettings: (cwd?: string) => Promise<Record<string, unknown>>,
    nativeOnly: boolean,
  ): void {
    const dataRoot = getDataRoot();
    const projectSkillRoot = (sessionId: string, cwd: string) => {
      const session = this.store.sessions.get(sessionId);
      return session?.cwd === cwd ? sessionProjectSkillRoot(this.store.projects, session) : undefined;
    };
    const resolveStandaloneSkills = (cwd: string, projectRoot?: string) =>
      this.application.resolveStandaloneSkills?.(cwd, projectRoot);
    const access = new SessionAccess(
      () => this.application.projects.list({ includeArchived: true }),
      sessionId => this.application.queries.getSession(sessionId),
      outsideRoot,
      new Set(process.env.VYKOR_DISABLE_ORDINARY_SESSION_BATCHES?.split(",").map(value => value.trim().toUpperCase())),
      id => this.store.runs.getSessionTask(id),
      {
        children: id => this.store.sessions.listChildren(id, { includeArchived: true }),
        remove: (id, guard) => this.application.commands.deleteReleasedTemporaryTree(id, guard),
        failed: error => this.log({ level: "warn", event: "session-client.cleanup.failed", error: String(error) }),
      },
    );
    this.sessionAccess = access;
    const ordinaryCreation = ordinarySessionCreation({
      access, libraryId: this.store.libraryId, commands: this.application.commands, outsideRoot, dataRoot,
      session: id => this.store.sessions.get(id),
      plan: id => this.store.sessions.getOrdinaryCreation(id),
      reserve: plan => this.store.sessions.reserveOrdinaryCreation(plan),
      modelService: this.services.model, resolveSettings: resolveRuntimeSettings,
    });
    this.application.sessionHandoff?.configurePreparation(ordinaryCreation.prepareHandoff);
    const attachmentDrafts = ordinaryAttachmentDrafts(access);
    const appContexts = ordinaryAppContexts(access, this.store.libraryId);
    this.app.onError((error) =>
      errorResponse(
        500,
        error instanceof Error ? error.message : String(error),
      ),
    );

    this.app.use("*", async (c, next) => {
      const traceId = this.requestTraces.assign(
        c.req.raw,
        c.req.header(TRACE_ID_HEADER),
      );
      const startedAt = Date.now();
      try {
        await next();
      } finally {
        c.res.headers.set(TRACE_ID_HEADER, traceId);
        this.log({
          level: "info",
          event: "http.request.completed",
          traceId,
          method: c.req.method,
          path: c.req.path,
          status: c.res.status,
          durationMs: Date.now() - startedAt,
        });
      }
    });

    this.app.use("*", async (c, next) => {
      const origin = c.req.header("origin");
      if (!origin || c.req.path.startsWith("/browser-host/")
        || c.req.path === "/computer-host" || c.req.path.startsWith("/computer-host/")) {
        await next();
        return;
      }
      const method = c.req.method === "OPTIONS"
        ? c.req.header("access-control-request-method") ?? "GET" : c.req.method;
      const mcpConfiguration = c.req.path === "/mcp/configuration" || c.req.path.startsWith("/mcp/configuration/");
      if (mcpConfiguration && !access.allowsDesktopPlatformOrigin(origin, method, c.req.path))
        return errorResponse(403, "MCP configuration requires a trusted management connection");
      if (!this.allowedOrigins.has(origin) && !access.allowsOrigin(origin, c.req.path, method))
        return errorResponse(403, "Origin is not allowed");
      const headers = {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": CORS_METHODS,
        "access-control-allow-headers": access.hasDesktopOrigin(origin)
          ? `${CORS_HEADERS}, ${DESKTOP_DOCUMENT_HEADER}` : CORS_HEADERS,
        "access-control-expose-headers": CORS_EXPOSE_HEADERS,
        "access-control-max-age": "600",
        vary: "Origin",
      };
      if (c.req.method === "OPTIONS")
        return new Response(null, { status: 204, headers });
      await next();
      for (const [name, value] of Object.entries(headers))
        c.res.headers.set(name, value);
    });

    this.app.use("*", protocolMiddleware);

    this.app.use("*", async (c, next) => {
      if (
        c.req.method === "GET" &&
        (c.req.path === "/health" || c.req.path === "/capabilities")
      ) {
        await next();
        return;
      }
      const authorization = c.req.header("authorization");
      const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
      const scopedToken = bearer && SESSION_ACCESS_TOKEN_PATTERN.test(bearer) ? bearer : undefined;
      const documentId = c.req.header(DESKTOP_DOCUMENT_HEADER);
      const origin = c.req.header("origin");
      const desktopRequest = documentId !== undefined || (!scopedToken && origin !== undefined &&
        (origin === DESKTOP_SESSION_ORIGIN || access.hasDesktopOrigin(origin)));
      if (desktopRequest || scopedToken) {
        if (desktopRequest && (!this.token || !this.authorized(c))) return errorResponse(401, "Unauthorized");
        const denied = desktopRequest
          ? documentId === undefined ? errorResponse(403, "Session credential does not allow this request")
            : await access.verifyDesktop(c.req.raw, documentId, c.req.path, () => readJson(c))
          : access.verify(c.req.raw, scopedToken!, c.req.path);
        if (denied) return denied;
        await next();
        if (c.res.headers.get("cache-control") !== "private, no-store")
          c.res.headers.set("cache-control", "no-store");
        return;
      } else {
        if (!this.authorized(c) || (!this.token && c.req.header("origin") &&
          (isSessionReadPath(c.req.path) || isDesktopExtensionReadPath(c.req.path) || sessionWriteOperation(c.req.path))))
          return errorResponse(401, "Unauthorized");
      }
      await next();
    });

    const trustedManagementAccess = (request: Request): Response | undefined => {
      if (!this.token) return errorResponse(401, "An authenticated management connection is required");
      if ((access.isScoped(request) || request.headers.has("origin") || request.headers.has("sec-fetch-site")) &&
        !access.isDesktopPlatformRequest(request)) {
        return errorResponse(403, "A trusted management connection is required");
      }
      return access.checkLifetime(request);
    };
    // Only the local host can bind a document. Window and ordinary SDK credentials cannot claim a page.
    if (this.token && this.application.pluginKernel) {
      this.app.use("/internal/plugin-pages/*", async (c, next) => {
        const request = c.req.raw;
        if (!this.localListener || !this.hostToken || request.headers.get("x-vykor-host-token") !== this.hostToken ||
            access.isScoped(request) || request.headers.has("origin") || request.headers.has("sec-fetch-site") ||
            request.headers.has(DESKTOP_DOCUMENT_HEADER) || !this.authorized(c) ||
            !this.application.diagnosticState?.accepting)
          return errorResponse(403, "host_authentication_required");
        await next();
      });
      this.app.route("/internal/plugin-pages", pluginPageRoutes(this.application.pluginKernel, this.pageLifetime.signal));
    }
    const trustedPersonalMemorySource = (request: Request, sessionId: string, operation: "prompt" | "prompt.edit") => {
      const available = () => !trustedManagementAccess(request) &&
        (!access.isScoped(request) || (!access.checkTarget(request, sessionId) && access.writeOperations(request).includes(operation)));
      if (!available()) return;
      return () => {
        if (!available()) throw new Error("The original management connection is no longer authorized.");
      };
    };
    this.app.use("/mcp/configuration/*", async (c, next) => {
      const denied = trustedManagementAccess(c.req.raw);
      if (denied) c.res = denied;
      else await next();
      c.res.headers.set("cache-control", "no-store");
    });

    for (const path of ["/providers/connection-test", "/providers/default-model", "/providers/:id/removal"]) {
      this.app.use(path, async (c, next) => {
        if (!this.token) return errorResponse(401, "Provider management requires an authenticated connection");
        await next();
        c.res.headers.set("cache-control", "no-store");
      });
    }

    this.app.get("/session-access", c =>
      this.token && !c.req.header("origin")
        ? c.body(null, 204) : errorResponse(403, "Session grants require a trusted native client"));
    this.app.post("/session-access", async c => {
      if (!this.token || c.req.header("origin")) return errorResponse(403, "Session grants require a trusted native client");
      try {
        const grant = access.issue(await readJson(c));
        return c.json(grant, 201, { "cache-control": "no-store" });
      } catch (error) {
        return error instanceof SessionAccessDenied ? error.response
          : errorResponse(400, error instanceof Error ? error.message : "Invalid session grant");
      }
    });
    this.app.post("/session-access/desktop", async c => {
      if (!this.token || !this.authorized(c) || c.req.header("origin") || c.req.header("sec-fetch-site"))
        return errorResponse(403, "Desktop documents require an authenticated native host");
      const requestSignal = c.req.raw.signal;
      try {
        const input = await readJson(c);
        requestSignal.throwIfAborted();
        const document = access.registerDesktop(input);
        const release = () => void document.close().catch(error =>
          this.log({ level: "warn", event: "desktop-document.cleanup.failed", error: String(error) }));
        const encoder = new TextEncoder();
        const heartbeatFrame = encoder.encode("\n");
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let finish: () => void;
        const stop = () => {
          clearInterval(heartbeat);
          document.signal.removeEventListener("abort", finish);
          requestSignal.removeEventListener("abort", release);
        };
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            finish = () => {
              stop();
              controller.close();
            };
            requestSignal.addEventListener("abort", release, { once: true });
            document.signal.addEventListener("abort", finish, { once: true });
            controller.enqueue(encoder.encode("ready\n"));
            heartbeat = setInterval(() => {
              if ((controller.desiredSize ?? 0) > 0) controller.enqueue(heartbeatFrame);
            }, 15_000);
            heartbeat.unref();
          },
          cancel() {
            stop();
            release();
          },
        });
        return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      } catch (error) {
        return error instanceof SessionAccessDenied ? error.response
          : errorResponse(400, error instanceof Error ? error.message : "Invalid Desktop document");
      }
    });
    this.app.delete("/session-access/:id", async c => {
      if (!this.token || c.req.header("origin")) return errorResponse(403, "Session grants require a trusted native client");
      try {
        await access.revoke(c.req.param("id"));
        return c.body(null, 204);
      } catch (error) {
        return error instanceof SessionAccessDenied ? error.response : applicationErrorResponse(error, 409);
      }
    });
    this.app.delete("/session-access/clients/:id", async c => {
      if (!this.token || c.req.header("origin")) return errorResponse(403, "Session grants require a trusted native client");
      try {
        await access.closeClient(c.req.param("id"));
        return c.body(null, 204);
      } catch (error) {
        return error instanceof SessionAccessDenied ? error.response : applicationErrorResponse(error, 409);
      }
    });
    this.app.get("/session-sidebar/projects", c =>
      jsonResponse({ projects: access.scopedProjects(c.req.raw).filter(project =>
        !project.archivedAt && !isHiddenManagedProjectPath(project.path)) }));
    this.app.get("/session-sidebar/library", c => this.token
      ? c.json({ id: this.store.libraryId }, 200, { "cache-control": "no-store" })
      : errorResponse(401, "Session library identity requires an authenticated connection"));
    this.app.get("/session-sidebar/write-access", c => access.isScoped(c.req.raw) ? c.json({
      libraryID: this.store.libraryId, clientID: access.clientID(c.req.raw), operations: access.writeOperations(c.req.raw),
      outsideProject: access.canCreateOutsideProject(c.req.raw),
    }, 200, { "cache-control": "no-store" }) : errorResponse(403, "An ordinary session credential is required"));
    this.app.get("/session-sidebar/models", c => ordinaryCreation.models(c.req.raw, c.req.query("projectId"), c.req.query("sessionId")));
    this.app.on(["POST", "DELETE"], "/sessions/:sessionId/host-prompt-context", async c => {
      if (!this.token || c.req.header("origin") || access.isScoped(c.req.raw))
        return errorResponse(403, "App contexts require a trusted native host");
      try { return appContexts.record(c.req.param("sessionId"), c.req.method === "DELETE", await readJson(c)); }
      catch (error) { return protocolValidationErrorResponse(error); }
    });
    this.app.get("/session-sidebar/activity", c =>
      scopedSessionActivity(c.req.raw, access, this.eventHub, this.application.queries, {
        libraryId: this.store.libraryId,
        latestCursors: (ids, types, matches) => this.store.conversations.latestSessionEventCursors(ids, types, matches),
        runs: id => id ? this.store.runs.listRuns(id) : this.store.runs.listAllRuns(),
        permissions: sessionId => this.store.permissions.list({ sessionId, status: "pending" }),
        goal: id => this.store.goals.getCurrentGoal(id, true),
      }));
    const agentStatus = (id: string) => {
      const session = this.store.sessions.get(id);
      if (!session) throw new Error("Agent session is no longer available");
      return { sessionID: id, status: session.status,
        needsInput: this.store.permissions.list({ sessionId: id, status: "pending" }).length > 0 };
    };
    const checkAgent = (request: Request, id: string, parentId?: string, taskId?: string) =>
      !access.isScoped(request) || !parentId || !taskId
        ? errorResponse(403, "An Agent view requires a scoped credential and its parent task")
        : access.checkViewTarget(request, id);
    this.app.get("/sessions/:sessionId/agent-status", async c => {
      const id = c.req.param("sessionId");
      const parent = c.req.query("agentParentId");
      const task = c.req.query("agentTaskId");
      const denied = checkAgent(c.req.raw, id, parent, task);
      if (denied) return denied;
      const run = c.req.query("runId");
      if (!run || !parent || !task || this.store.runs.getSessionTask(task)?.runId !== run)
        return jsonResponse(agentStatus(id));
      let model: { startedAt: number; lastStreamAt?: number; lastProgressAt?: number } | undefined;
      try {
        const { details } = await this.jobs.read({
          sessionId: parent, target: { kind: "agent", jobId: task, runId: run }, maxChars: 1,
        });
        const activity = details?.activity as { runId?: unknown; model?: Record<string, unknown> } | undefined;
        const timing = activity?.runId === run ? activity?.model : undefined;
        const startedAt = timing?.startedAt;
        if (timing && typeof startedAt === "number" && Number.isFinite(startedAt)) {
          const lastStreamAt = timing.lastStreamAt;
          const lastProgressAt = timing.lastProgressAt;
          model = { startedAt,
            ...(typeof lastStreamAt === "number" && Number.isFinite(lastStreamAt) ? { lastStreamAt } : {}),
            ...(typeof lastProgressAt === "number" && Number.isFinite(lastProgressAt) ? { lastProgressAt } : {}),
          };
        }
      } catch { /* A finished run may no longer have live timing. */ }
      return checkAgent(c.req.raw, id, parent, task) ?? jsonResponse({ ...agentStatus(id),
        ...(model && this.store.runs.getSessionTask(task)?.runId === run ? { model } : {}),
      });
    });
    this.app.get("/sessions/:sessionId/agent-status/stream", c => {
      const id = c.req.param("sessionId");
      return checkAgent(c.req.raw, id, c.req.query("agentParentId"), c.req.query("agentTaskId")) ??
        this.eventHub.agentStatus(c.req.raw, access, id, () => agentStatus(id));
    });

    this.app.route(
      "/",
      createSystemRoutes({
        restartPreparedHealth: () => this.restartPreparedHealth,
        memoryManagementReady: Boolean(this.services.memory?.update && this.services.memory?.clear),
        version: this.version,
        commandCatalog: this.services.commandCatalog,
        resolveRuntimeSettings,
        settingsService: this.services.settings,
        settingsLibraryID: this.store.libraryId,
        settingsTransferAccess: request => access.checkLifetime(request) ?? access.checkAdmission(request),
        desktopScoped: request => access.isScoped(request),
        providerService: this.services.provider,
        modelService: this.services.model,
        control: this.application.control,
        retention: this.application.retention,
        attachmentLimits: this.application.attachments.limits,
        mcpOAuthInstanceId: this.application.mcpOAuthOperations?.oauthInstanceId,
        pluginAppsReady: !!this.application.pluginApps && !!this.application.pluginAppConversation,
        scopedSessionReadsReady: Boolean(this.token),
        desktopExtensionReadsReady: Boolean(this.token && this.services.plugin?.desktopCatalog && this.services.plugin.desktopResource),
        sessionFilesReady: !!this.application.files,
        browserBridgeReady: () => this.browserBridgeListening,
        pluginLifecycle: this.application.pluginLifecycle,
      }),
    );
    if (this.services.settings) {
      this.app.route("/settings", createEnvironmentSettingsRoutes({
        resolveSettings: resolveRuntimeSettings, nativeOnly,
        invalidateRuntimes: () => this.application.control.invalidateRuntimes(),
      }));
    }
    this.app.route("/settings", createPersonalTextRoutes(request =>
      trustedManagementAccess(request) ?? access.checkAdmission(request)));
    const { memory, settings } = this.services;
    const inspectPersonalization = this.application.inspectPersonalization?.bind(this.application);
    if (memory && settings && inspectPersonalization) {
      this.app.route("/settings", createPersonalizationSettingsRoutes({
        project: projectId => this.store.projects.get(projectId), inspect: inspectPersonalization, memory,
        refreshSettings: async () => {
          await settings.get();
          await this.application.control.invalidateRuntimes();
        },
      }));
    }
    this.app.route("/", createMaintenanceRoutes({
      maintenance: this.application.createMaintenanceService?.({
        settings: this.services.settings, logs: () => this.maintenanceLogs,
        beforeClose: () => {
          access.retireForApplicationClose();
          this.closeDesktopBridges();
          this.restartPreparedHealth = { ok: true, ...(this.version ? { version: this.version } : {}),
            ...this.application.control.healthSnapshot(),
            ready: false, accepting: false, restartPrepared: true };
        },
      }),
      usageScope: request => access.restrictsDesktopProjects(request)
        ? sessionId => !access.checkTarget(request, sessionId)
        : undefined,
      desktopScoped: request => access.isScoped(request),
      checkLifetime: request => access.checkLifetime(request),
      requestSignal: request => access.streamSignal(request),
    }));
    if (this.browserBridge) {
      this.app.route("/browser-host", createBrowserHostRoutes(this.browserBridge, () => this.browserBridgeListening));
    }
    if (this.computerBridge && computerToken) {
      this.app.route("/computer-host", createComputerHostRoutes({
        bridge: this.computerBridge,
        available: () => this.computerBridgeListening,
        token: computerToken,
        submit: (connectionId, sessionId, rawInput, request) => admitComputerPrompt(
          this.application.interactions, sessionId, rawInput, this.requestTraces.get(request), connectionId,
        ),
      }));
    }
    this.app.route(
      "/attachments",
      createAttachmentRoutes(this.application.attachments, attachmentDrafts),
    );
    this.app.route("/sessions", createSessionAttachmentRoutes(this.application.attachments, access,
      (sessionId, assetId) => this.store.conversations.hasVisibleSessionAttachment(sessionId, assetId)));
    this.app.route(
      "/memory",
      createMemoryRoutes({
        memoryService: this.services.memory,
        control: this.application.control,
      }),
    );
    this.app.route(
      "/facts",
      createFactsRoutes({ facts: this.application.facts }),
    );
    this.app.route(
      "/auth",
      createAuthRoutes({
        authService: this.services.auth,
        control: this.application.control,
      }),
    );
    this.app.route(
      "/",
      createServiceRoutes({
        sessionAccess: access,
        projectSkillRoot,
        desktopChangeRevision: () => this.application.desktopChangeRevision ?? 0,
        pluginInstallLifecycle: this.application.pluginInstallLifecycle,
        contextService: this.services.context,
        dreamService: this.services.dream,
        profileService: this.services.profile,
        outputStyleService: this.services.outputStyle,
        projectInitService: this.services.projectInit,
        pluginService: this.services.plugin,
        pluginKernel: this.application.pluginKernel,
        pluginLifecycle: this.application.pluginLifecycle ?? createExclusivePluginLifecycle(this.application.control),
        skillService:
          this.services.skill ??
          this.application.skills ??
          createSkillManagementService({ projects: this.application.projects }),
        resolveStandaloneSkills,
        agentPersonaService: this.services.agentPersona,
        hooksService: this.services.hooks,
        control: this.application.control,
      }),
    );
    this.app.route(
      "/mcp",
      createMcpRoutes({
        runtimes: this.application.mcpRuntimes,
        oauth: this.application.mcpOAuth,
        operations: this.application.mcpOAuthOperations,
        checkLifetime: request => access.checkLifetime(request),
      }),
    );
    this.app.route("/mcp/configuration", createMcpConfigurationRoutes(
      new McpConfigApplicationService({ coordinator: this.application.mcpRuntimes }),
    ));
    this.app.route("/git", createGitRoutes({
      gitService: this.services.git,
      sessionReview: async (request, sessionId) => {
        const session = this.application.queries.getSession(sessionId);
        if (!session) return undefined;
        const restricted = access.restrictsDesktopProjects(request);
        const project = restricted && session.projectId ? access.creationProject(request, session.projectId) : undefined;
        const assertCurrent = () => {
          const denied = access.checkTarget(request, sessionId) ?? access.checkAdmission(request);
          if (denied) throw new SessionAccessDenied(denied);
          if (!restricted) return;
          const current = project && access.creationProject(request, project.id);
          const currentSession = this.application.queries.getSession(sessionId);
          if (!project || !current || current.path !== project.path || currentSession?.projectId !== project.id || currentSession.cwd !== session.cwd)
            throw new SessionAccessDenied(errorResponse(403, "当前窗口未获准查看此会话的 Git 仓库。"));
        };
        assertCurrent();
        const worktree = project && relative(project.path, session.cwd) !== ""
          ? await this.application.taskWorktrees?.reviewTarget(session, project) : undefined;
        const environment = worktree?.environment ?? readWorkspaceGitEnvironment(await resolveRuntimeSettings(sessionSettingsRoot(session)));
        const pinned = project ? await scopedWorkspaceGit(session.cwd, environment, worktree?.path ?? project.path, project.path) : undefined;
        assertCurrent();
        const git = new GitReviewService(async (cwd, args, maxBuffer) => {
          assertCurrent();
          if (restricted && !pinned) throw new Error("会话工作目录不在获准的 Git 仓库中。");
          if (pinned && args.includes("--show-toplevel")) return pinned.root;
          const result = await runWorkspaceGit([...(pinned?.args ?? []), ...args], cwd, environment, { maxBuffer });
          if (result.code !== 0) throw new Error(result.stderr || result.stdout || "Git 执行失败。");
          if (environment.kind === "wsl" && args.includes("--show-toplevel")) {
            const path = wslPathToHostPath(result.stdout.trim());
            if (!path) throw new Error("会话仓库没有可读取的宿主路径。");
            return path;
          }
          return result.stdout;
        });
        return { cwd: pinned?.root ?? session.cwd, git, assertCurrent };
      },
    }));
    this.app.route("/channels", createChannelRoutes(this.application.channels));
    this.app.route(
      "/channels",
      createChannelControlRoutes({
        ...(this.application.channelRuntime
          ? { runtime: this.application.channelRuntime }
          : {}),
        ...(this.application.channelOnboarding
          ? { onboarding: this.application.channelOnboarding }
          : {}),
        tokenConfigured: Boolean(this.token),
      }),
    );
    const scheduleScope: ScheduleScope = request => {
      if (!access.restrictsDesktopProjects(request)) return undefined;
      const allowsRunSession = (sessionId: string) => !access.checkTarget(request, sessionId);
      return {
        allowsRunSession,
        allowsRunTarget: ({ projectIds }) => !access.checkLifetime(request) &&
          projectIds.length > 0 && projectIds.every(id => !!access.creationProject(request, id)),
        allowsTask: ({ destination, sessionId, createdFromSessionId, projectPaths = [] }) =>
          !access.checkLifetime(request) &&
          projectPaths.every(path => access.permitsDesktopProjectPath(request, path)) &&
          (!sessionId || allowsRunSession(sessionId)) &&
          (!createdFromSessionId || allowsRunSession(createdFromSessionId)) &&
          (destination === "chat" ? !!sessionId : projectPaths.length > 0),
        checkEffect: async task => {
          if (task.destination === "chat") return;
          const mode = task.permissionProfile?.mode ?? "workspace_write";
          const settings = await resolveRuntimeSettings(task.projectPaths?.[0]);
          const permission = settings.permission as { mode?: unknown } | undefined;
          if (mode === "full_access" && normalizeApprovalMode(permission?.mode) !== "full_access")
            return errorResponse(403, "定时任务的执行权限超出当前项目允许的范围。");
          return access.checkLifetime(request);
        },
      };
    };
    this.app.get("/schedules/activity", c => scheduleActivity(
      c.req.raw, this.eventHub, access, this.application.schedules, this.store.libraryId, scheduleScope,
    ));
    this.app.route(
      "/schedules",
      createScheduleRoutes({ schedules: this.application.schedules, libraryId: this.store.libraryId, scope: scheduleScope,
        admit: request => access.checkLifetime(request) ?? access.checkAdmission(request) }),
    );
    this.app.route("/notes", createRetiredNotesRoutes());
    this.app.route(
      "/background-shells",
      createBackgroundShellRoutes({
        backgroundShells: this.application.backgroundShells,
        jobs: this.jobs,
      }),
    );
    this.app.route("/jobs", createJobRoutes(this.jobs));
    this.app.route("/", createOrdinarySessionOperationsRoutes({
      access, libraryId: this.store.libraryId, commands: this.application.commands,
      projectSkillRoot, resolveStandaloneSkills,
      sessionHandoff: this.application.sessionHandoff,
      getSession: id => this.store.sessions.get(id),
      forkReceipt: id => this.store.sessions.getOrdinaryCreation(id)?.fingerprint,
      recordForkReceipt: (session, fingerprint) => this.store.sessions.reserveOrdinaryCreation({
        id: session.id, cwd: session.cwd, fingerprint, settingsJson: '{"kind":"persistent-fork"}', completed: true,
      }),
      children: id => this.store.sessions.listChildren(id, { includeArchived: true }),
      contextService: this.services.context, modelService: this.services.model,
      control: this.application.control, resolveSettings: resolveRuntimeSettings, outsideRoot, jobs: this.jobs,
      ownsWorkflow: (sessionId, jobId) => {
        const workflow = this.store.workflows.loadRun(jobId);
        if (workflow?.ownerSessionId !== sessionId) return false;
        if (!workflow.ownerInputId && !workflow.ownerRunId) return true;
        const input = workflow.ownerInputId && this.store.conversations.getInput(workflow.ownerInputId);
        const run = workflow.ownerRunId && this.store.runs.getRun(workflow.ownerRunId);
        return !!input && !!run && input.sessionId === sessionId && run.sessionId === sessionId && run.inputId === input.id;
      },
    }));
    this.app.route(
      "/permissions",
      createPermissionRoutes({
        permissions: this.application.permissions,
        traces: this.requestTraces,
        scoped: {
          access, libraryId: this.store.libraryId,
          trustedManagementAccess: request => trustedManagementAccess(request) ?? access.checkAdmission(request),
          getRun: id => this.store.runs.getRun(id),
          getRequest: id => this.application.permissions.getRequest(id),
          desktopReplyTarget: request => this.application.permissions.desktopReplyTarget(request),
          hasLiveReplyContext: id => this.application.permissions.hasLiveReplyContext(id),
        },
      }),
    );
    this.app.route(
      "/terminals",
      createTerminalRoutes(
        this.terminals, this.terminalEvents, request => access.streamSignal(request),
        request => {
          if (!access.restrictsDesktopProjects(request)) return undefined;
          return ({ scope, projectId }) => {
            if (access.checkLifetime(request)) return false;
            if (scope.kind === "project") return !!access.creationProject(request, scope.projectId);
            return !!projectId && !!access.creationProject(request, projectId) &&
              !access.checkTarget(request, scope.sessionId);
          };
        },
        request => access.isScoped(request) ? ({ scope, projectId }) => {
          const denied = access.checkLifetime(request) ?? access.checkAdmission(request) ??
            (scope.kind === "session" ? access.checkTarget(request, scope.sessionId) : undefined) ??
            (access.restrictsDesktopProjects(request) && (!projectId || !access.creationProject(request, projectId))
              ? errorResponse(403, "当前窗口未获准在此项目启动终端。") : undefined);
          if (denied) throw new SessionAccessDenied(denied);
        } : undefined,
      ),
    );
    if (this.application.taskWorktrees)
      this.app.route("/worktrees", createTaskWorktreeRoutes(this.application.taskWorktrees, access, Boolean(this.token)));
    this.app.route("/projects/git", createProjectGitSettingsRoutes({
      projects: this.application.projects, access, libraryID: this.store.libraryId, tokenConfigured: Boolean(this.token),
      agentEnvironment: async path => {
        if (nativeOnly) return { kind: "native" };
        const settings = await resolveRuntimeSettings(path);
        return { ...readWorkspaceGitEnvironment(settings), env: (settings.agentEnvironment as { env?: Record<string, string> } | undefined)?.env };
      },
      assertWriteReady: () => {
        if (!this.application.diagnosticState?.accepting) throw new ApplicationError(409, "后台尚未就绪，暂不能保存 Git 身份。");
      },
    }));
    this.app.route("/projects", createProjectRoutes(this.application.projects,
      async path => nativeOnly ? { kind: "native" } : readWorkspaceGitEnvironment(await resolveRuntimeSettings(path)), access));
    this.app.route("/sessions", createSessionFileRoutes(this.application.files, access));
    this.app.route("/sessions", createAuxiliarySessionRoutes({
      access, libraryId: this.store.libraryId, queries: this.application.queries,
      commands: this.application.commands, resolveSettings: resolveRuntimeSettings,
    }));
    this.app.route(
      "/sessions",
      createSessionUtilityRoutes({
        maintenance: this.application.maintenance,
        access, libraryId: this.store.libraryId,
      }),
    );
    this.app.route(
      "/sessions",
      createSessionRoutes({
        access,
        libraryId: this.store.libraryId,
        onSnapshot: cursor => this.application.events.markSnapshot(cursor),
        dataRoot,
        ordinaryCreation,
        queries: this.application.queries,
        commands: this.application.commands,
        interactions: this.application.interactions,
        traces: this.requestTraces,
      }),
    );
    this.app.route("/sessions", createSessionGoalRoutes(this.application.goals, {
      access, libraryId: this.store.libraryId, ownsAttachmentDraft: attachmentDrafts.owns,
    }));
    this.app.route("/sessions", createSessionPluginUiHistoryRoutes(this.application.pluginUiHistory));
    if (this.application.pluginApps && this.application.pluginAppConversation) {
      this.app.route("/sessions", createSessionPluginAppsRoutes(this.application.pluginApps, this.application.pluginAppConversation));
    }
    this.app.route(
      "/sessions",
      createRunExecutionRoutes({
        application: this.application.interactions,
        traces: this.requestTraces,
        access,
        trustedPersonalMemorySource,
        libraryId: this.store.libraryId,
        allowsEditAttachment: (sessionId, messageId, requestId, assetId) => {
          const submitted = this.store.conversations.getInput(requestId);
          const edit = submitted?.metadata.edit as { sourceMessageId?: unknown } | undefined;
          if (submitted?.sessionId === sessionId && edit?.sourceMessageId === messageId)
            return submitted.attachments.some(attachment => attachment.assetId === assetId);
          const source = this.store.conversations.listMessages(sessionId).find(message => message.id === messageId && message.role === "user");
          const input = source?.inputId ? this.store.conversations.getInput(source.inputId) : undefined;
          return !!input && input.sessionId === sessionId && input.attachments.some(attachment => attachment.assetId === assetId);
        },
        ordinaryPrompt: ordinaryPromptRoute(access, {
          libraryId: this.store.libraryId,
          receipt: id => this.store.conversationTransactions.getOrdinaryPromptReceipt(id),
          hasInput: id => this.store.conversations.getInput(id) !== undefined,
          ownsAttachmentDraft: attachmentDrafts.owns,
          appContexts: appContexts.resolve,
          bindHandoff: this.application.sessionHandoff?.bindSource.bind(this.application.sessionHandoff),
          personalMemorySource: trustedPersonalMemorySource,
        }, this.application.interactions),
      }),
    );
    this.app.route("/events", this.eventHub.createRoutes(access, this.store.libraryId));
  }

  private authorized(c: Context): boolean {
    if (!this.token) return true;
    return c.req.header("authorization") === `Bearer ${this.token}`;
  }

  private closeDesktopBridges(): void {
    this.pageLifetime.abort();
    this.browserBridgeListening = false;
    this.computerBridgeListening = false;
    this.browserBridge?.close();
    this.computerBridge?.close();
  }

  private log(event: ObservabilityEvent): void {
    this.maintenanceLogs.push({ ...event, timestamp: new Date().toISOString() });
    if (this.maintenanceLogs.length > 1000) this.maintenanceLogs.shift();
    this.logger(event);
  }
}

export async function startVykorServer(
  options: VykorServerOptions = {},
): Promise<{
  server: VykorHttpServer;
  listen: ListenResult;
}> {
  const server = new VykorHttpServer(options);
  try {
    const listen = await server.listen(options);
    return { server, listen };
  } catch (error) {
    try {
      await server.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "Vykor server startup and cleanup failed",
      );
    }
    throw error;
  }
}

function throwFailures(failures: unknown[], message: string): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}
import { createSessionPluginAppsRoutes } from "./routes/session-plugin-apps.js";
